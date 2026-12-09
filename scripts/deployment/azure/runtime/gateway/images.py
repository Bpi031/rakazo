"""Inline image decoding shared by the Chat and Responses transports."""

import base64
import binascii

from .errors import InferenceImageError


def inline_image(part, remaining, *, responses=False):
    extra = {'file_id', 'prompt_cache_breakpoint'} if responses else set()
    if (set(part) - {'type', 'image_url', 'detail'} - extra) or part.get('file_id') is not None:
        raise InferenceImageError('image_input', 'Images require inline data')
    url = part.get('image_url')
    if not isinstance(url, str):
        raise InferenceImageError('image_input', 'Images require inline data')
    if len(url) > 32 + 4 * ((remaining + 2) // 3):
        raise InferenceImageError('image_bytes', 'Image exceeds its byte allowance')
    prefix, separator, encoded = url.partition(',')
    if not separator or prefix not in ('data:image/png;base64', 'data:image/jpeg;base64', 'data:image/webp;base64'):
        raise InferenceImageError('image_input', 'Images require inline PNG, JPEG or WebP data')
    try: data = base64.b64decode(encoded, validate=True)
    except (ValueError, binascii.Error) as exc:
        raise InferenceImageError('image_input', 'Invalid image encoding') from exc
    if len(data) > remaining:
        raise InferenceImageError('image_bytes', 'Image exceeds its byte allowance')
    if base64.b64encode(data).decode('ascii') != encoded:
        raise InferenceImageError('image_input', 'Invalid image encoding')
    matches_mime = (data.startswith(b'\x89PNG\r\n\x1a\n') if prefix.startswith('data:image/png;') else
                    data.startswith(b'\xff\xd8\xff') if prefix.startswith('data:image/jpeg;') else
                    data.startswith(b'RIFF') and data[8:12] == b'WEBP')
    if not matches_mime:
        raise InferenceImageError('image_input', 'Image does not match its declared MIME type')
    detail = part.get('detail')
    details = ('auto', 'low', 'high', 'original') if responses else ('auto', 'low', 'high')
    if detail is not None and detail not in details:
        raise InferenceImageError('image_input', 'Unsupported image detail')
    result = {'url': url}
    if detail is not None: result['detail'] = detail
    return {'type': 'image_url', 'image_url': result}, len(data)
