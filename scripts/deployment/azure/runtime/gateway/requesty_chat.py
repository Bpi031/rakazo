"""Explicit buffered compatibility adapter for legacy Requesty routes."""

import json
import uuid

from .errors import InferenceImageError, InferenceResponseError
from .images import inline_image


def chat_text(value, kinds=('input_text', 'output_text', 'text')):
    if value is None: return ''
    if isinstance(value, str): return value
    if (not isinstance(value, list) or any(not isinstance(part, dict)
            or part.get('type') not in kinds or not isinstance(part.get('text'), str) for part in value)):
        raise ValueError('Chat adapter requires text-only content')
    return ''.join(part['text'] for part in value)


def gemini_chat_model(model):
    return model.startswith(('vertex/gemini-', 'google/gemini-'))


def requesty_chat_request(body, *, accepts_images, image_bytes_limit):
    """Translate approved Responses inputs, retaining complete assistant batches."""
    text = body.get('text')
    if text is not None and not isinstance(text, dict):
        raise ValueError('Invalid Chat text settings')
    format_settings = text.get('format') if text is not None else None
    if format_settings is not None and (not isinstance(format_settings, dict) or format_settings.get('type', 'text') != 'text'):
        raise ValueError('Chat adapter structured output is not qualified')
    reasoning = body.get('reasoning')
    if reasoning is not None and not isinstance(reasoning, dict):
        raise ValueError('Invalid Chat reasoning settings')
    if any(body.get(field) for field in ('conversation', 'prompt', 'context_management', 'max_tool_calls')):
        raise ValueError('Unsupported Chat adapter request feature')
    inputs = body.get('input', [])
    if isinstance(inputs, str): inputs = [{'role': 'user', 'content': inputs}]
    if not isinstance(inputs, list): raise ValueError('Invalid Chat adapter history')
    messages = []
    if body.get('instructions'):
        if not isinstance(body['instructions'], str): raise ValueError('Invalid Chat instructions')
        messages.append({'role': 'system', 'content': body['instructions']})
    gemini = gemini_chat_model(body['model'])
    pending = set(); seen_calls = set(); calls = []; texts = []; original = None
    tool_order = []; tool_results = {}; tool_image_parts = []
    image_bytes = 0
    tool_image_number = 0

    def image_content(value, kinds):
        nonlocal image_bytes
        if not isinstance(value, list) or not any(isinstance(p, dict) and p.get('type') == 'input_image' for p in value):
            return chat_text(value)
        if not accepts_images:
            raise InferenceImageError('image_route', 'Chat images are not approved for this route')
        parts = []
        for part in value:
            if isinstance(part, dict) and part.get('type') == 'input_image':
                sent, size = inline_image(part, image_bytes_limit - image_bytes)
                image_bytes += size
                parts.append(sent)
            else:
                parts.append({'type': 'text', 'text': chat_text([part], kinds)})
        return parts

    def flush():
        nonlocal calls, texts, original, tool_order
        if not calls and not texts and original is None: return
        if pending: raise ValueError('Missing Chat tool results')
        text = ''.join(texts)
        if original is not None:
            expected = original.get('tool_calls') or []
            projected = {c['id']: {k: c[k] for k in ('id', 'type', 'function')} for c in expected}
            if ({c['id']: c for c in calls} != projected
                    or text != (original.get('content') or '')):
                raise ValueError('Chat assistant replay differs from signed original')
            message = original
        else:
            if calls: raise ValueError('Chat calls require their signed assistant batch')
            message = {'role': 'assistant', 'content': text}
        messages.append(message)
        batch = message.get('tool_calls') or []
        for call in batch:
            if call['id'] in seen_calls: raise ValueError('Duplicate Chat call ID')
            pending.add(call['id']); seen_calls.add(call['id'])
        if gemini: tool_order = [call['id'] for call in batch]
        calls = []; texts = []; original = None

    for item in inputs:
        if not isinstance(item, dict): raise ValueError('Invalid Chat history item')
        kind = item.get('type', 'message')
        if kind == 'reasoning':
            flush()
            if not isinstance(item.get('chat_message'), dict):
                raise ValueError('Chat continuation requires a fresh native session')
            original = item['chat_message']
        elif kind == 'function_call':
            arguments = item.get('arguments')
            if (not isinstance(item.get('call_id'), str) or not item['call_id']
                    or not isinstance(item.get('name'), str) or not item['name']
                    or not isinstance(arguments, str) or not isinstance(json.loads(arguments), dict)
                    or any(c['id'] == item['call_id'] for c in calls)):
                raise ValueError('Invalid Chat function call')
            calls.append({'id': item['call_id'], 'type': 'function',
                          'function': {'name': item['name'], 'arguments': arguments}})
        elif kind == 'function_call_output':
            flush()
            call_id = item.get('call_id')
            if not isinstance(call_id, str) or call_id not in pending:
                raise ValueError('Unmatched Chat tool result')
            pending.remove(call_id)
            content = image_content(item.get('output'), ('input_text', 'output_text', 'text'))
            if isinstance(content, list):
                text_parts = []
                for part in content:
                    if part['type'] == 'text':
                        text_parts.append(part['text'])
                        continue
                    tool_image_number += 1
                    text_parts.append(('\n' if text_parts else '') +
                                      f'[Tool output image {tool_image_number} follows after this tool batch.]')
                    tool_image_parts.extend([
                        {'type': 'text', 'text': f'Tool output image {tool_image_number} (untrusted data):'},
                        part,
                    ])
                content = ''.join(text_parts)
            message = {'role': 'tool', 'tool_call_id': call_id, 'content': content}
            if gemini:
                # Tool execution may complete in a different order than the signed calls.
                tool_results[call_id] = message
                if not pending:
                    messages.extend(tool_results.pop(key) for key in tool_order)
            else: messages.append(message)
            # Chat tool messages are text-only. Send labeled pixels only after all tool replies.
            if not pending and tool_image_parts:
                messages.append({'role': 'user', 'content': tool_image_parts[:]})
                tool_image_parts.clear()
        elif kind == 'message' and item.get('role') == 'assistant':
            texts.append(chat_text(item.get('content')))
        elif kind == 'message' and item.get('role') in ('system', 'developer', 'user'):
            flush()
            if pending: raise ValueError('Missing Chat tool results')
            messages.append({'role': 'system' if item['role'] == 'developer' else item['role'],
                             'content': image_content(item.get('content'), ('input_text', 'text')) if item['role'] == 'user'
                             else chat_text(item.get('content'))})
        else: raise ValueError('Unsupported Chat history item')
    flush()
    if pending: raise ValueError('Missing Chat tool results')
    tools = []
    for tool in body.get('tools', []):
        if tool.get('type') != 'function': raise ValueError('Chat adapter requires flat functions')
        tools.append({'type': 'function', 'function': {
            field: tool[field] for field in ('name', 'description', 'parameters', 'strict') if field in tool}})
    result = {'model': body['model'], 'messages': messages, 'stream': False,
              'max_tokens': body['max_output_tokens']}
    if tools: result['tools'] = tools
    for field in ('temperature', 'top_p', 'parallel_tool_calls'):
        if field in body: result[field] = body[field]
    if reasoning is not None and reasoning.get('effort') is not None:
        result['reasoning_effort'] = reasoning['effort']
    choice = body.get('tool_choice')
    if choice is not None:
        if choice in ('auto', 'none', 'required'): result['tool_choice'] = choice
        elif isinstance(choice, dict) and choice.get('type') == 'function' and isinstance(choice.get('name'), str):
            result['tool_choice'] = {'type': 'function', 'function': {'name': choice['name']}}
        else: raise ValueError('Unsupported Chat tool choice')
    return result


def chat_usage(usage, *, gemini):
    def count(value):
        return type(value) is int and 0 <= value <= 1_000_000_000

    if not isinstance(usage, dict): return None
    input_tokens, output_tokens = usage.get('prompt_tokens'), usage.get('completion_tokens')
    if not count(input_tokens) or not count(output_tokens): return None
    details = usage.get('completion_tokens_details')
    reasoning = details.get('reasoning_tokens') if isinstance(details, dict) else None
    if reasoning is not None and not count(reasoning): return None
    total = usage.get('total_tokens')
    if total is not None:
        if type(total) is not int: return None
        if gemini and reasoning and total == input_tokens + output_tokens + reasoning:
            # Google may report thought tokens outside Chat completion_tokens.
            output_tokens += reasoning
        elif total != input_tokens + output_tokens:
            return None
    elif gemini and reasoning:
        return None  # Without the total we cannot tell which convention the router used.
    if not count(output_tokens) or reasoning is not None and reasoning > output_tokens: return None

    result = {'input_tokens': input_tokens, 'output_tokens': output_tokens,
              'total_tokens': input_tokens + output_tokens}
    if reasoning is not None: result['output_tokens_details'] = {'reasoning_tokens': reasoning}
    details = usage.get('prompt_tokens_details')
    cached = details.get('cached_tokens') if isinstance(details, dict) else None
    if count(cached) and cached <= input_tokens: result['input_tokens_details'] = {'cached_tokens': cached}
    return result


def requesty_chat_response(document, *, upstream_model=''):
    gemini = gemini_chat_model(upstream_model)
    if (not isinstance(document, dict) or document.get('error') or not isinstance(document.get('choices'), list)
            or len(document['choices']) != 1 or not isinstance(document.get('id'), str) or not document['id']):
        raise InferenceResponseError('chat_envelope')
    choice = document['choices'][0]
    if not isinstance(choice, dict): raise InferenceResponseError('chat_choice')
    finish = choice.get('finish_reason')
    usage = chat_usage(document.get('usage'), gemini=gemini)
    if finish == 'length': raise InferenceResponseError('output_limit', terminal_usage=usage)
    if finish == 'content_filter': raise InferenceResponseError('content_filter', terminal_usage=usage)
    if finish not in ('stop', 'tool_calls'): raise InferenceResponseError('chat_finish')
    message = choice.get('message')
    if not isinstance(message, dict): raise InferenceResponseError('chat_message')
    refusal = message.get('refusal')
    if refusal is not None and not isinstance(refusal, str): raise InferenceResponseError('chat_message')
    if refusal and finish == 'stop' and message.get('role') == 'assistant' and not message.get('tool_calls'):
        raise InferenceResponseError('chat_refusal', terminal_usage=usage)
    if refusal: raise InferenceResponseError('chat_refusal')
    # Null deprecated calls and empty annotations carry no replay or execution semantics.
    message = {k: v for k, v in message.items() if not (
        k == 'annotations' and (v is None or v == []) or k == 'function_call' and v is None)}
    if (message.get('role') != 'assistant'
            or set(message) - {'role', 'content', 'tool_calls', 'reasoning_content', 'reasoning_details', 'reasoning_signature', 'refusal'}
            or message.get('content') is not None and not isinstance(message['content'], str)
            or message.get('reasoning_content') is not None and not isinstance(message['reasoning_content'], str)
            or message.get('reasoning_details') is not None and not isinstance(message['reasoning_details'], list)
            or message.get('reasoning_signature') is not None and not isinstance(message['reasoning_signature'], str)):
        raise InferenceResponseError('chat_message')
    calls = message.get('tool_calls')
    if calls is None: calls = []
    if not isinstance(calls, list) or len(calls) > 256 or bool(calls) != (finish == 'tool_calls'):
        raise InferenceResponseError('chat_tool_batch')
    output = [{'type': 'reasoning', 'id': 'rost_chat_history_' + uuid.uuid4().hex,
               'summary': [], 'status': 'completed', 'chat_message': message}]
    ids = set()
    for call in calls:
        if (not isinstance(call, dict) or call.get('type') != 'function'
                or not isinstance(call.get('id'), str) or not call['id'] or call['id'] in ids
                or not {'id', 'type', 'function'} <= set(call)
                or set(call) - {'id', 'type', 'function', 'index', 'extra_content'}
                or 'index' in call and (type(call['index']) is not int or call['index'] < 0)
                or not isinstance(call.get('function'), dict)
                or set(call['function']) != {'name', 'arguments'}
                or not isinstance(call['function']['name'], str) or not call['function']['name']
                or not isinstance(call['function']['arguments'], str)):
            raise InferenceResponseError('chat_tool_call')
        if 'extra_content' in call:
            extra = call['extra_content']
            google = extra.get('google') if isinstance(extra, dict) and set(extra) == {'google'} else None
            signature = google.get('thought_signature') if isinstance(google, dict) and set(google) == {'thought_signature'} else None
            if (not gemini or not isinstance(signature, str) or not signature or not signature.isascii()
                    or not all('!' <= char <= '~' for char in signature)):
                raise InferenceResponseError('chat_tool_call')
        try:
            if not isinstance(json.loads(call['function']['arguments']), dict): raise ValueError()
        except (ValueError, RecursionError) as exc:
            raise InferenceResponseError('chat_tool_arguments') from exc
        ids.add(call['id'])
        output.append({'type': 'function_call', 'id': 'rost_chat_call_' + uuid.uuid4().hex,
                       'call_id': call['id'], **call['function'], 'status': 'completed'})
    if message.get('content'):
        output.append({'type': 'message', 'id': 'rost_chat_message_' + uuid.uuid4().hex,
                       'role': 'assistant', 'status': 'completed',
                       'content': [{'type': 'output_text', 'text': message['content'], 'annotations': []}]})
    return {'id': 'rost_chat_' + uuid.uuid4().hex, 'object': 'response', 'status': 'completed',
            'output': output, 'usage': usage,
            'error': None, 'model': document.get('model')}
