"""Replay one approved, already-rendered review packet. See eval/replay.md."""

import argparse
import hashlib
import json
import re
import sys
import unicodedata
from pathlib import Path
from types import MappingProxyType

import jsonschema

ENGINE = Path(__file__).resolve().parents[1] / "engine"
# The renderer used by this evaluation profile, not the consumer's current pin.
PROFILE = {
    "engine_sha": "4c1431ae9c29e0d15a1f92fa410113849b1d7e08",
    "model": "gpt-6.2-sol",
    "effort": "medium",
    "cli_version": "0.169.1",
}
CONTEXT = {
    ".codex-ci/pr-diff.patch", ".codex-ci/changed-files.txt",
    ".codex-ci/review-commits.txt", ".codex-ci/review-inventory.md",
    ".codex-ci/state-prev.json", ".codex-ci/review-discussion-context.md",
}


def digest(data):
    return hashlib.sha256(data).hexdigest()


def require(condition):
    if not condition:
        raise ValueError("invalid replay")


def unique(pairs):
    obj = dict(pairs)
    require(len(obj) == len(pairs))
    return obj


def decode(data):
    result = json.loads(data.decode("utf-8"), object_pairs_hook=unique)
    require(isinstance(result, dict))
    return result


def checked_packet(data, approval, rules):
    # Check the original bytes before parsing. Only the caller's independent
    # approval identifies the sanitized source snapshot and rules as a pair.
    require(approval.keys() == PROFILE.keys() | {"receipt", "head", "description_sha256", "rules_sha256"})
    require(all(approval[key] == value for key, value in PROFILE.items()))
    require(approval["receipt"] == digest(data))
    require(rules.strip() and approval["rules_sha256"] == digest(rules))
    require(re.fullmatch("[0-9a-f]{40}", approval["head"]))

    packet = decode(data)
    require(packet.keys() == {"prompt", "files"})
    prompt, files = packet["prompt"], packet["files"]
    require(isinstance(prompt, str) and isinstance(files, dict))
    prompt.encode("utf-8")
    require(CONTEXT < files.keys())
    require(len({path.casefold() for path in files}) == len(files))
    for path, contents in files.items():
        require(isinstance(contents, str))
        contents.encode("utf-8")  # Reject unpaired surrogates in JSON escapes.
        require(unicodedata.is_normalized("NFC", path))
        path.encode("utf-8")
        require(not re.search(r"[\\:\x00-\x1f\x7f]", path))
        parts = path.casefold().split("/")
        require(not {"", ".", "..", ".git"}.intersection(parts))
        require(".codex-ci" not in parts or path in CONTEXT)
        require(all(part == part.rstrip(". ") for part in parts))
    require(files[".codex-ci/state-prev.json"] == "{}")
    require(files[".codex-ci/review-discussion-context.md"] == "")
    require(files[".codex-ci/pr-diff.patch"].strip())

    # Match the actual body slot, not a copy of the evidence in the diff.
    marker = "- **PR description**:\n"
    scope = "\n\n## Review Scope (This Run)\n"
    require(prompt.count(marker) == prompt.count(scope) == 1)
    body, separator, tail = prompt.split(marker)[1].partition(scope)
    require(separator and body.strip() not in {"", "(no description)", "(withheld for recall evaluation)"})
    require(len(body.encode()) <= 4000 and digest(body.encode()) == approval["description_sha256"])
    require(tail.startswith("\n- **Mode**: full\n"))
    require(re.findall(r"^- \*\*Head SHA\*\*: (.+)$", tail, re.M) == [approval["head"]])
    return prompt, MappingProxyType(files)


def replay(data, approval, rules, review):
    """A trusted, isolated caller supplies a one-shot review function."""
    prompt, files = checked_packet(data, approval, rules)
    context = MappingProxyType({**PROFILE, "receipt": approval["receipt"]})
    response = review(prompt, files, context)
    require(isinstance(response, dict))
    require(response.keys() == {"receipt", "raw", "double"})
    require(response["receipt"] == approval["receipt"] and type(response["double"]) is bool)
    raw = response["raw"]
    schema = json.loads((ENGINE / "output-schema.json").read_bytes())
    require(jsonschema.Draft202012Validator(schema).is_valid(raw))
    state = raw["state"]
    require(state["last_reviewed_head_sha"] == approval["head"])
    require(state["review_count"] == 1 and state["schema_version"] == 1)
    require(not raw["prior_issue_evaluations"] and raw["review_markdown"].strip())
    return response


def main(review=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", required=True, type=Path)
    parser.add_argument("--rules", required=True, type=Path)
    parser.add_argument("--double", action="store_true", help="check transport only, never grade")
    args = parser.parse_args()
    if not args.double and review is None:
        sys.exit("isolated reviewer unavailable")
    try:
        data = sys.stdin.buffer.read()
        approval = decode(args.manifest.read_bytes())

        def double(prompt, files, context):
            return {"double": True, "receipt": context["receipt"], "raw": {
                "review_markdown": "Offline transport double. No review performed.",
                "inline_comments": [], "new_findings": [], "prior_issue_evaluations": [],
                "state": {"schema_version": 1, "last_reviewed_head_sha": approval["head"],
                          "review_count": 1, "updated_at": "2000-01-01T00:00:00Z",
                          "pr_summary": "Synthetic transport check"},
            }}

        result = replay(data, approval, args.rules.read_bytes(), double if args.double else review)
        print(json.dumps(result, allow_nan=False))
    except Exception:
        # Even an adapter exception or schema diagnostic can contain private inputs.
        sys.exit("invalid replay")


if __name__ == "__main__":
    main()
