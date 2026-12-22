'use strict';

// The files the engine writes into its working folder, `.codex-ci`. Its JavaScript writers take their names
// from here, and a test checks every name the shell and Python steps use against this list. At a local run's
// exit, a `.codex-ci` holding anything else keeps the whole worktree (run-worktree.cjs). A file written over one
// of these names can't be told apart, so it goes with the run's files after their retention.

const ENGINE_FILES = Object.freeze({
  changeImpactJson: 'change-impact.json',
  changeImpactMarkdown: 'change-impact.md',
  changedFiles: 'changed-files.txt',
  changedFilesFull: 'changed-files-full.txt',
  reviewOutput: 'codex-review-output.json',
  focusedWorkers: 'focused-workers.json',
  ledgerEvidence: 'ledger-evidence.json',
  outputSchema: 'output-schema.json',
  prDiff: 'pr-diff.patch',
  prDiffFull: 'pr-diff-full.patch',
  priorProjection: 'prior-projection.json',
  reviewCommits: 'review-commits.txt',
  discussionContextJson: 'review-discussion-context.json',
  discussionContextMarkdown: 'review-discussion-context.md',
  reviewInventory: 'review-inventory.md',
  reviewPrevious: 'review-prev.md',
  reviewPrompt: 'review-prompt.md',
  rules: 'rules.md',
  rulesWorkerPatch: 'rules-worker.patch',
  statePrevious: 'state-prev.json',
});

const WORKER_SUFFIXES = Object.freeze(['json', 'jsonl', 'stderr.log']);

/** A focused or rules worker's output (`json`), event log (`jsonl`) or stderr (`stderr.log`). */
function workerFile(index, suffix) {
  if (!Number.isInteger(index) || index < 0 || !WORKER_SUFFIXES.includes(suffix)) throw new Error(`no worker file ${index}.${suffix}`);
  return `focused-worker-${index}.${suffix}`;
}

function isEngineFile(name) {
  if (Object.values(ENGINE_FILES).includes(name)) return true;
  const worker = /^focused-worker-(0|[1-9][0-9]*)\.(.+)$/.exec(name);
  return worker !== null && WORKER_SUFFIXES.includes(worker[2]);
}

module.exports = { ENGINE_FILES, workerFile, isEngineFile };
