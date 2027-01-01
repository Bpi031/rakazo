"""Validate operator-owned route registries before startup or catalog projection."""

import json
from pathlib import Path
import re
from urllib.parse import urlsplit

from . import resources


EFFORTS = frozenset(("minimal", "low", "medium", "high", "xhigh", "max", "ultra"))
MAX_ROUTE_OUTPUT = 32_768


def load_routes(path):
    document = json.loads(Path(path).read_text())
    if (not isinstance(document, dict) or set(document) != {"schema", "routes"}
            or document["schema"] not in ("rost/foundry-routes/v1", "rost/inference-routes/v2")
            or not isinstance(document["routes"], list) or not document["routes"]
            or resources.too_many(len(document["routes"]), 4)):
        raise ValueError("invalid route registry")
    extended = document["schema"] == "rost/inference-routes/v2"
    result = {}
    for row in document["routes"]:
        fields = {"model", "base_url", "credential_file", "auth_header", "enabled"}
        if extended: fields |= {"provider", "upstream_model", "reasoning_effort"}
        optional = {"endpoint_fallbacks", "buffered_responses", "reasoning_efforts", "input_modalities", "parallel_tool_calls", "opaque_reasoning_replay", "upstream_api", "max_output_tokens", "guarded_responses"} if extended else set()
        if not isinstance(row, dict) or not fields <= set(row) or set(row) - fields - optional: raise ValueError("invalid route")
        if "max_output_tokens" in row and (type(row["max_output_tokens"]) is not int
                or not 16 <= row["max_output_tokens"] <= MAX_ROUTE_OUTPUT):
            raise ValueError("invalid route output token budget")
        if "input_modalities" in row and row["input_modalities"] not in (["text"], ["text", "image"]):
            raise ValueError("invalid input modalities")
        if "endpoint_fallbacks" in row and type(row["endpoint_fallbacks"]) is not bool:
            raise ValueError("invalid endpoint failover setting")
        if any(not isinstance(row[field], str) for field in fields - {"enabled", "reasoning_effort"}):
            raise ValueError("invalid route field")
        url = urlsplit(row["base_url"])
        if (url.scheme != "https" or url.username or url.password or url.query or url.fragment
                or url.port not in (None, 443) or not re.fullmatch(r"[A-Za-z0-9_.-]{1,128}", row["model"])
                or row["model"] in result or type(row["enabled"]) is not bool
                or row["auth_header"] not in ("api-key", "Authorization")
                or not re.fullmatch(r"/run/secrets/[a-z0-9_-]+", row["credential_file"])):
            raise ValueError("unapproved route configuration")
        provider = row.get("provider", "azure")
        guarded = row.get("guarded_responses", False)
        if type(guarded) is not bool or guarded and (row['enabled'] or row.get('upstream_api') != 'responses'
                or provider not in ('openai', 'azure', 'requesty') or row.get('buffered_responses')
                or row.get('endpoint_fallbacks') or row.get('opaque_reasoning_replay')):
            raise ValueError('guarded Responses routes must remain disabled pending qualification')
        if not guarded and 'upstream_api' in row and (row['upstream_api'] not in ('responses', 'chat_completions')
                or provider != 'requesty' or row.get('buffered_responses') is not True
                or row['upstream_api'] == 'chat_completions' and row.get('opaque_reasoning_replay') is not True):
            raise ValueError('Chat compatibility requires an explicit buffered Requesty route with signed replay')
        if 'parallel_tool_calls' in row and (type(row['parallel_tool_calls']) is not bool
                or not guarded and (provider != 'requesty' or row.get('buffered_responses') is not True)):
            raise ValueError('tool-call serialization requires an explicit buffered Requesty route')
        if 'opaque_reasoning_replay' in row and (type(row['opaque_reasoning_replay']) is not bool
                or provider != 'requesty' or row.get('buffered_responses') is not True):
            raise ValueError('opaque reasoning replay requires an explicit buffered Requesty route')
        if "buffered_responses" in row and (type(row["buffered_responses"]) is not bool
                or provider != "requesty"):
            raise ValueError("buffered Responses requires an explicit Requesty route")
        if row.get("endpoint_fallbacks") and provider != "openrouter":
            raise ValueError("endpoint failover requires an explicit OpenRouter route")
        if provider == "azure":
            if (not re.fullmatch(r"[a-z0-9-]+\.(?:openai|services\.ai)\.azure\.com", url.hostname or "")
                    or url.path != "/openai/v1"
                    or (extended and not re.fullmatch(r"[A-Za-z0-9_.-]{1,128}", row["upstream_model"]))):
                raise ValueError("unapproved Azure route")
        elif provider == "openrouter":
            if (url.hostname != "openrouter.ai" or url.path != "/api/v1" or row["auth_header"] != "Authorization"
                    or not re.fullmatch(r"[A-Za-z0-9_-]+/[A-Za-z0-9_.-]{1,128}", row["upstream_model"])):
                raise ValueError("unapproved OpenRouter route")
        elif provider == "requesty":
            if (url.hostname != "router.requesty.ai" or url.path != "/v1" or row["auth_header"] != "Authorization"
                    or not (re.fullmatch(r"[A-Za-z0-9_-]+/[A-Za-z0-9_.-]{1,128}(?::flex)?", row["upstream_model"])
                            or row["upstream_model"] in ("gpt-6.1-sol", "azure/gpt-6.2-sol@eastus"))):
                raise ValueError("unapproved Requesty route")
        elif provider == "openai":
            if (url.hostname != "api.openai.com" or url.path != "/v1" or row["auth_header"] != "Authorization"
                    or not re.fullmatch(r"[A-Za-z0-9_.-]{1,128}", row["upstream_model"])):
                raise ValueError("unapproved OpenAI route")
        else: raise ValueError("unapproved provider")
        if extended and row["reasoning_effort"] is not None and (not isinstance(row["reasoning_effort"], str) or row["reasoning_effort"] not in EFFORTS):
            raise ValueError("unapproved reasoning effort")
        selectable = row.get("reasoning_efforts")
        if "reasoning_efforts" in row and (not isinstance(selectable, list) or not 1 <= len(selectable) <= 7
                or any(not isinstance(level, str) or level not in EFFORTS for level in selectable)
                or len(set(selectable)) != len(selectable) or row.get("reasoning_effort") not in selectable):
            raise ValueError("invalid route reasoning capabilities")
        if selectable is None and provider != "openai" and row.get("reasoning_effort") in ("xhigh", "max", "ultra"):
            raise ValueError("reasoning effort is not qualified for this provider")
        if provider == "openai" and row["upstream_model"] == "gpt-6.1-sol" and (row["reasoning_effort"] == "minimal" or "minimal" in (selectable or [])):
            raise ValueError("GPT-6.1 Sol does not support minimal reasoning")
        result[row["model"]] = row
    if not result: raise ValueError("empty routes")
    return result
