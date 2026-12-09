"""Shared protocol failures used by the relay and its adapters."""


class InferenceImageError(ValueError):
    public = {
        'image_route': (403, 'INFERENCE_IMAGE_UNSUPPORTED', 'The selected model cannot read images. Choose a model with image support.'),
        'tool_image_route': (403, 'INFERENCE_IMAGE_UNSUPPORTED', 'This model route has not been approved to read images returned by tools.'),
        'image_input': (422, 'INFERENCE_IMAGE_INVALID', 'An image could not be read. Reattach it as a PNG, JPEG, or WebP.'),
        'image_bytes': (413, 'INFERENCE_IMAGE_BYTES', 'Images in this request, including chat history and tool results, exceed 1 MB. Use smaller images or a fresh chat.'),
    }

    def __init__(self, reason, message):
        super().__init__(message)
        self.reason = reason


class InferenceResponseError(ValueError):
    reasons = frozenset({
        'response_json', 'chat_envelope', 'chat_choice', 'output_limit', 'content_filter',
        'chat_finish', 'chat_message', 'chat_refusal', 'response_refusal', 'chat_tool_batch', 'chat_tool_call',
        'chat_tool_arguments', 'native_output', 'reasoning_replay', 'response_stream',
        'response_body_limit', 'response_event_limit',
        'continuation_encoding', 'continuation_record_limit', 'continuation_history_limit',
        'continuation_capacity', 'continuation_unavailable', 'continuation_missing',
        'continuation_invalid',
    })

    def __init__(self, reason, *, size=None, limit=None, terminal_usage=None):
        if reason not in self.reasons: raise ValueError('invalid response diagnostic code')
        super().__init__(reason)
        self.reason = reason
        self.size = size
        self.limit = limit
        self.terminal_usage = terminal_usage
