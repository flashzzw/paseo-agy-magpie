"""Gemini request normalization from the existing WSL Magpie adapter."""

import json
from itertools import groupby
from urllib.parse import unquote, urlsplit

DEFAULT = 'default'
CONTINUE_TEXT = 'Continue.'
COMPACT_LAST_TEXT = 'Write the summary of the conversation above that the system prompt asks for.'
COMPACT_LEAD = 2048
COMPACT_SYSTEM_MARKERS = (
    'You are a helpful AI assistant tasked with summarizing conversations.',
    'You are a context summarization agent.',
    'You are a context summarization assistant.',
    'You are a specialized system component responsible for distilling chat history into a structured XML <state_snapshot>',
    'You are the component that summarizes a conversation when its context window is about to overflow.',
    'You are a context compaction engine. Your summary will REPLACE the original messages in the conversation context window.',
    'You are a helpful assistant that compacts conversation context.',
    'You are compacting a long conversation so it can continue WITHOUT losing context.',
    'You are UPDATING an existing conversation summary with new activity so the conversation can continue WITHOUT losing context.',
)


def _is_function_response_part(part):
    return isinstance(part, dict) and ('functionResponse' in part or 'function_response' in part)


def _mergeable_role(turn):
    # Keep function responses in their own turns and preserve extension fields.
    if isinstance(turn, dict) and turn.keys() == {'role', 'parts'}:
        role, parts = turn['role'], turn['parts']
        if role in ('user', 'model') and isinstance(parts, list) and parts:
            if not any(_is_function_response_part(part) for part in parts):
                return role
    return None


def _system_instruction_text(request):
    instruction = request.get('systemInstruction') or request.get('system_instruction')
    if isinstance(instruction, str):
        return instruction
    if not isinstance(instruction, dict):
        return ''
    parts = instruction.get('parts')
    if not isinstance(parts, list):
        return ''
    return '\n'.join(part['text'] for part in parts if isinstance(part, dict) and isinstance(part.get('text'), str))


def _is_compacting_system(request):
    head = _system_instruction_text(request)[:COMPACT_LEAD]
    return any(marker in head for marker in COMPACT_SYSTEM_MARKERS)


def sanitize_gemini_contents(request):
    """Repair Gemini contents shapes that upstream rejects with HTTP 400 model-turn errors.

    Workaround for yetone/magpie#7702 until magpie's Gemini->Gemini streaming passthrough
    applies the same normalization as its translation path:
    1. Move functionResponse parts emitted under role='model' (agy #650) to role='user'.
    2. Split user turns mixing functionResponse with text/media (#1533 / #8446).
    3. Merge adjacent compatible turns of the same role.
    4. Append a trailing user turn when contents still ends with role='model' (#7702).
    Returns True only when request['contents'] was modified.
    """
    contents = request.get('contents')
    if not isinstance(contents, list) or not contents:
        return False

    changed = False
    normalized = []
    for turn in contents:
        if not isinstance(turn, dict) or not isinstance(turn.get('parts'), list):
            normalized.append(turn)
            continue
        role = turn.get('role')
        parts = turn['parts']

        if role == 'model' and any(_is_function_response_part(p) for p in parts):
            changed = True
            if all(_is_function_response_part(p) for p in parts):
                normalized.append({**turn, 'role': 'user'})
                continue
            group_is_resp = None
            group_parts = []
            for part in parts:
                part_is_resp = _is_function_response_part(part)
                if group_is_resp is not None and part_is_resp != group_is_resp:
                    normalized.append({'role': 'user' if group_is_resp else 'model', 'parts': group_parts})
                    group_parts = []
                group_is_resp = part_is_resp
                group_parts.append(part)
            if group_parts:
                normalized.append({'role': 'user' if group_is_resp else 'model', 'parts': group_parts})
            continue

        if role == 'user':
            responses = [p for p in parts if _is_function_response_part(p)]
            rest = [p for p in parts if not _is_function_response_part(p)]
            if responses and rest:
                changed = True
                normalized.append({'role': 'user', 'parts': responses})
                normalized.append({'role': 'user', 'parts': rest})
                continue

        normalized.append(turn)

    merged = []
    for role, turns in groupby(normalized, _mergeable_role):
        if role is None:
            merged.extend(turns)
            continue
        first = next(turns)
        extra_parts = [part for turn in turns for part in turn['parts']]
        if extra_parts:
            changed = True
            merged.append({'role': role, 'parts': [*first['parts'], *extra_parts]})
        else:
            merged.append(first)

    last = merged[-1]
    if isinstance(last, dict) and last.get('role') == 'model':
        changed = True
        ask = COMPACT_LAST_TEXT if _is_compacting_system(request) else CONTINUE_TEXT
        merged.append({'role': 'user', 'parts': [{'text': ask}]})

    if changed:
        request['contents'] = merged
    return changed


def generation_model(path):
    clean_path = urlsplit(path).path
    resource, _, method = unquote(clean_path).partition('/models/')[2].rpartition(':')
    return resource if method in ('generateContent', 'streamGenerateContent') else ''


def rewrite_gemini_request(path, body, level_for):
    resource = generation_model(path)
    if not resource:
        return body
    request = json.loads(body)
    if not isinstance(request, dict):
        return body
    changed = sanitize_gemini_contents(request)
    if unquote(urlsplit(path).path).endswith(':streamGenerateContent'):
        level = level_for(resource)
        if level == DEFAULT:
            generation = request.get('generationConfig') or request.get('generation_config')
            generation = generation if isinstance(generation, dict) else {}
            thinking = generation.get('thinkingConfig') or generation.get('thinking_config')
            if isinstance(thinking, dict):
                for budget_field in ('thinkingBudget', 'thinking_budget'):
                    if budget_field in thinking:
                        del thinking[budget_field]
                        changed = True
        elif level is not None:
            generation_key = 'generationConfig' if 'generationConfig' in request or 'generation_config' not in request else 'generation_config'
            generation = request.get(generation_key)
            if not isinstance(generation, dict):
                generation = {}
                request[generation_key] = generation
            thinking_key = 'thinkingConfig' if 'thinkingConfig' in generation or 'thinking_config' not in generation else 'thinking_config'
            thinking = generation.get(thinking_key)
            if not isinstance(thinking, dict):
                thinking = {}
                generation[thinking_key] = thinking
            for field in ('thinkingBudget', 'thinking_budget', 'thinking_level'):
                thinking.pop(field, None)
            thinking['thinkingLevel'] = level.upper()
            changed = True
    if not changed:
        return body
    return json.dumps(request, ensure_ascii=False).encode()


