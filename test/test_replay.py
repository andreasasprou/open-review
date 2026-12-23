"""Synthetic replay through the native renderer, inventory and output parser."""

import json
import subprocess
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from eval import replay

ROOT = Path(__file__).resolve().parents[1]
ENGINE = ROOT / "engine"
SCRIPT = ROOT / "eval/replay.py"
BODY = "Added a read. Measured 12 → 16 bytes per connection.\n"
RULES = b"# Example rules\nCheck the cost of reads.\n"


def encode(value):
    return json.dumps(value, sort_keys=True, ensure_ascii=False).encode()


class ReplayTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        tmp = TemporaryDirectory()
        cls.addClassCleanup(tmp.cleanup)
        cls.root = root = Path(tmp.name)
        cls.rules = root / "rules.md"
        cls.rules.write_bytes(RULES)
        cls.manifest = root / "approval.json"
        source = {"src/example.js": "export const size = 16;\n"}
        cls.head = replay.digest(encode(source))[:40]
        ci = root / ".codex-ci"
        ci.mkdir()
        diff = """diff --git a/src/example.js b/src/example.js
--- a/src/example.js
+++ b/src/example.js
@@ -1 +1 @@
-export const size = 12;
+export const size = 16;
"""
        files = {
            "pr-diff.patch": diff, "changed-files.txt": "src/example.js\n",
            "review-commits.txt": "Update example\n", "state-prev.json": "{}",
            "review-discussion-context.md": "",
        }
        for name, text in files.items():
            (ci / name).write_text(text)
        files["review-inventory.md"] = subprocess.check_output(
            ["node", ENGINE / "inventory-diff.cjs", ci / "pr-diff.patch"], text=True)
        cls.files = {**source, **{f".codex-ci/{k}": v for k, v in files.items()}}
        renderer = [sys.executable, ENGINE / "interpolate-code-review.py"]
        (root / "template").write_bytes(subprocess.check_output([
            *renderer, "assemble", "--rules", cls.rules,
            "--parent-model", replay.PROFILE["model"], "--child-model", "gpt-6-luna"]))
        cls.prompt = cls.render(BODY)
        cls.data = encode({"prompt": cls.prompt, "files": cls.files})
        cls.approval = {**replay.PROFILE, "head": cls.head, "receipt": replay.digest(cls.data),
                        "description_sha256": replay.digest(BODY.encode()),
                        "rules_sha256": replay.digest(RULES)}
        cls.manifest.write_bytes(encode(cls.approval))

    @classmethod
    def render(cls, body):
        (cls.root / "body").write_text(body)
        return subprocess.check_output(
            [sys.executable, ENGINE / "interpolate-code-review.py"],
            cwd=cls.root, text=True, env={
                "CODE_REVIEW_TEMPLATE_PATH": "template", "PR_BODY_FILE": "body",
                "PR_TITLE": "Example", "HEAD_SHA": cls.head, "REVIEW_MODE": "full",
            })

    def test_rendered_placeholders_never_reach_reviewer_even_with_matching_hashes(self):
        for marker in ("(no description)", "(withheld for recall evaluation)"):
            for body in (marker, marker + "\n", "  " + marker + "\t"):
                with self.subTest(body=body):
                    prompt = self.render(body)
                    self.assertIn("- **PR description**:\n" + body + "\n\n## Review Scope", prompt)
                    data = encode({"prompt": prompt, "files": self.files})
                    approval = {**self.approval, "receipt": replay.digest(data),
                                "description_sha256": replay.digest(body.encode())}
                    with self.assertRaises(ValueError):
                        replay.replay(data, approval, RULES, lambda *_: self.fail("dispatched"))

    def test_rendered_body_must_still_match_the_full_original(self):
        for body in ["a" * 3999 + "é", "See ${HEAD_SHA} for evidence."]:
            prompt = self.render(body)
            self.assertNotIn(body, prompt)
            data = encode({"prompt": prompt, "files": self.files})
            approval = {**self.approval, "receipt": replay.digest(data),
                        "description_sha256": replay.digest(body.encode())}
            with self.assertRaises(ValueError):
                replay.replay(data, approval, RULES, lambda *_: self.fail("dispatched"))

    def cli(self, data, *args):
        return subprocess.run([sys.executable, "-I", SCRIPT, "--manifest", self.manifest,
                               "--rules", self.rules, *args], cwd=self.root, input=data,
                              capture_output=True, env={"PATH": ""})

    def test_double_is_private_and_native_output_parses(self):
        result = self.cli(self.data, "--double")
        self.assertEqual((result.returncode, result.stderr), (0, b""))
        response = json.loads(result.stdout)
        self.assertIs(response["double"], True)
        self.assertEqual(response["receipt"], self.approval["receipt"])
        self.assertNotIn(b"connection", result.stdout)
        with TemporaryDirectory() as directory:
            Path(directory, "codex-review-output.json").write_bytes(encode(response["raw"]))
            subprocess.run(["node", "-e", """
                const {parseOutput} = require('./engine/index.cjs');
                const parsed = parseOutput(process.argv[1], {recordCaughtError() {}});
                require('node:assert/strict').equal(parsed.reviewState.last_reviewed_head_sha, process.argv[2]);
            """, directory, self.head], cwd=ROOT, check=True, capture_output=True)

    def test_no_ambient_reviewer_or_error_disclosure(self):
        for data, flags, error in [(self.data, [], b"isolated reviewer unavailable"),
                                   (b"private input", ["--double"], b"invalid replay")]:
            result = self.cli(data, *flags)
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual((result.stdout, result.stderr.strip()), (b"", error))

    def test_approved_input_is_read_only_and_response_must_match(self):
        response = json.loads(self.cli(self.data, "--double").stdout)

        def inspect(prompt, files, context):
            self.assertIn(BODY, prompt)
            self.assertIn(RULES.decode(), prompt)
            self.assertEqual(files, self.files)
            self.assertEqual(context, {**replay.PROFILE, "receipt": self.approval["receipt"]})
            with self.assertRaises(TypeError):
                files["x"] = "changed"
            return response

        self.assertEqual(replay.replay(self.data, self.approval, RULES, inspect), response)
        for key, value in [("receipt", "0" * 64), ("double", 0), ("raw", {})]:
            with self.assertRaises(ValueError):
                replay.replay(self.data, self.approval, RULES, lambda *_: {**response, key: value})
        for key, value in [("last_reviewed_head_sha", "b" * 40), ("review_count", 2)]:
            raw = response["raw"]
            altered = {**raw, "state": {**raw["state"], key: value}}
            with self.assertRaises(ValueError):
                replay.replay(self.data, self.approval, RULES, lambda *_: {**response, "raw": altered})

    def test_wrong_bytes_and_pins_never_reach_reviewer(self):
        for data, approval, rules in [
            (self.data + b"\n", self.approval, RULES),
            (self.data, self.approval, RULES + b"\n"),
            *((self.data, {**self.approval, key: "x"}, RULES) for key in self.approval),
        ]:
            with self.assertRaises(ValueError):
                replay.replay(data, approval, rules, lambda *_: self.fail("dispatched"))

    def test_even_allowlisted_contamination_fails_before_dispatch(self):
        def reject(data, **changes):
            approval = {**self.approval, "receipt": replay.digest(data), **changes}
            with self.assertRaises(ValueError):
                replay.replay(data, approval, RULES, lambda *_: self.fail("dispatched"))

        reject(b'{"prompt":"extra",' + self.data[1:])
        reject(self.data.replace(b'"files": {', b'"files": {"src/example.js":"extra",'))
        reject(encode({"prompt": self.prompt, "files": self.files, "expected": "answer"}))
        for key in ["../x", "a//x", "/x", "a/./x", "a\\x", ".git/config", "Src/example.js",
                    ".codex-ci/prior-projection.json", ".codex-ci/state-prev.json",
                    ".codex-ci/review-discussion-context.md", ".codex-ci/hidden"]:
            reject(encode({"prompt": self.prompt, "files": {**self.files, key: "extra"}}))
        for body in ["", "(withheld for recall evaluation)", "a" * 3999 + "é"]:
            reject(encode({"prompt": self.prompt.replace(BODY, body), "files": self.files}),
                   description_sha256=replay.digest(body.encode()))
        for before, after in [(BODY, BODY[:-1]), (BODY, "later edit"), (self.head, "c" * 40),
                              ("**Mode**: full", "**Mode**: incremental")]:
            reject(encode({"prompt": self.prompt.replace(before, after), "files": self.files}))
