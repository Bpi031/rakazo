"""Print a private route-registry candidate with the approved agent output caps."""

import argparse
import json
from pathlib import Path
import re


AGENT_OUTPUT_CAP = 32_768


def profile(row):
    model = row.get("upstream_model", "")
    provider = row.get("provider")
    api = row.get("upstream_api", "responses")
    if (provider, model, api) == ("requesty", "vertex/gemini-4-neon", "chat_completions"):
        return "neon"
    if (provider == "requesty" and api in ("responses", "chat_completions")
            and isinstance(model, str)
            and re.fullmatch(r"(?:openai/|azure/)?gpt-6\.2-sol(?:@[a-z0-9-]+)?", model)):
        return "sol"
    if api == "responses" and provider in ("openai", "azure") and model == "gpt-6.2-sol":
        return "sol"
    return None


def qualify(document):
    if set(document) != {"schema", "routes"} or document["schema"] != "rost/inference-routes/v2":
        raise ValueError("expected a v2 route registry")
    found = set()
    rows = []
    for row in document["routes"]:
        name = profile(row) if row["enabled"] is True else None
        if name:
            if name in found:
                raise ValueError("expected one enabled route per model profile")
            found.add(name)
            row = {**row, "max_output_tokens": AGENT_OUTPUT_CAP}
        rows.append(row)
    if found != {"neon", "sol"}:
        raise ValueError("qualified Gemini and GPT Sol routes are required")
    return {**document, "routes": rows}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("registry", type=Path)
    args = parser.parse_args()
    try:
        print(json.dumps(qualify(json.loads(args.registry.read_text())), indent=2))
    except (OSError, ValueError, KeyError, TypeError):
        parser.exit(1, "Cannot qualify this route registry; no file was changed.\n")


if __name__ == "__main__":
    main()
