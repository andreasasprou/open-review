# Replay one frozen review

Use this for an offline experiment where the author's original evidence matters.
Ordinary recall still withholds both the description and discussion. This entry
point never looks up a PR or publishes results.

## Prepare the input privately

Keep the input, approval and results outside this repository. Use a sanitized
snapshot captured at the time of the change. If the original description is
unavailable, exclude the case. A revision alone cannot recover that text.

1. Use neutral identifiers. Remove private data, later fixes, discussion,
   outcomes and grading hints. Freeze the source and supporting files for
   both sides of a comparison.
2. Render a full prompt with the pinned native renderer, the selected trusted
   rule pack, the original sanitized description and a synthetic head.
   Check the entire body before approval. The renderer takes at most 4,000
   UTF-8 bytes. A truncated or substituted description invalidates the case.
3. Feed one UTF-8 JSON object on stdin. Its only fields are `prompt` (the
   rendered string) and `files` (repository-relative paths to text). Include
   source files and the six files listed in `CONTEXT` in [replay.py](replay.py).
   Generate the inventory from the frozen patch. Discussion is the empty
   string and previous state is the string `{}`.
4. Independently approve one manifest per input. It contains exactly the
   four fields in `PROFILE` plus these four fields. Hashes are lowercase hex.

   - `receipt` is SHA-256 of the exact stdin bytes, including any newline.
   - `head` is the approved synthetic revision. For the fixture it is the
     first 40 hex characters of SHA-256 of the UTF-8 source map serialized
     with Python's `json.dumps(sources, sort_keys=True, ensure_ascii=False)`,
     before adding supporting files.
   - `rules_sha256` covers the exact rule pack bytes.
   - `description_sha256` covers the complete sanitized body in UTF-8,
     before rendering.

The manifest binds the rendered prompt, source map and rule pack together.
Review that association before freezing it. A manifest regenerated from an
untrusted packet cannot establish provenance or detect private content.
[test_replay.py](../test/test_replay.py) builds a synthetic example.

## Check the transport

With Python 3 and the test dependency `jsonschema`, run this in a private
environment. Only the explicit double is built in.

```sh
python3 -I eval/replay.py --double --manifest approval.json --rules rules.md < packet.json
```

The double returns a receipt and schema-valid synthetic output on stdout.
Never score a double, a failed check or a missing response. Without a
reviewer the command fails with `isolated reviewer unavailable`.

## Supply an isolated reviewer

A trusted harness can call `eval.replay.main(review)` with the same arguments
except `--double`, or use `replay(data, approval, rules, review)` directly
with packet bytes, a manifest dict and rule bytes. The callback receives
`(prompt, files, context)` exactly once after validation. The file map and
context are read-only. Context holds the profile and receipt for the harness.
Expose only the prompt and in-memory file reads to the reviewer.

The callback runs in the caller's process with the same file, environment
and network access. Read-only maps do not confine it. A separately isolated
harness must supply the reviewer, isolate each trial and enforce the profile
and model catalog. Keep the host, credentials, network, tools, helpers and
earlier runs out of the reviewer's reach. The adapter includes no model client.

Return a dict containing exactly `receipt`, `double` (boolean) and `raw`
(the native output object). Keep trial IDs, timing and digests privately
alongside the response. Only pass `raw` to the native output parser.
