const assert = require('node:assert/strict');
const { execFileSync, spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { cpSync, readFileSync, writeFileSync, mkdtempSync, mkdirSync, rmSync, existsSync, symlinkSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const { test } = require('node:test');

const action = readFileSync(resolve(__dirname, '../action.yml'), 'utf8');

test('first v4 prompt hides old state issues while a v4 continuation retains them', () => {
  const { preparePromptState } = require('../engine/index.cjs');
  const state = { schema_version: 1, review_count: 3,
    open_issues: [{ id: 'RETRY-CONTROL-001' }], pr_summary: 'Old review' };
  assert.deepEqual(preparePromptState(state, null), { ...state, open_issues: [] });
  assert.deepEqual(preparePromptState(state, { schema_version: 4 }), state);
  assert.match(action, /preparePromptState\(.*priorProjection/);
  assert.match(readFileSync(resolve(__dirname, '../engine/run-local.sh'), 'utf8'), /preparePromptState/);
});

test('hosted post-processing failure logs the ledger code and message', () => {
  const script = block('Post results', 'script');
  assert.match(script, /catch \(error\) \{[\s\S]*?recordCaughtError\(\{ recorder, error, operation: "review\.workflow", stage: "post_results"[\s\S]*?console\.error\([^\n]*error\?\.code[^\n]*error\?\.message/);
});

async function postResultsWithPr(getPr) {
  const updates = [];
  const root = mkdtempSync(join(tmpdir(), 'open-review-post-'));
  mkdirSync(join(root, 'open-review'));
  symlinkSync(resolve(__dirname, '../engine'), join(root, 'open-review/engine'));
  const github = { rest: {
    pulls: { get: getPr },
    checks: { update: async ({ check_run_id, conclusion, output }) => { updates.push([check_run_id, conclusion, output.title]); } },
  } };
  const core = { setFailed: (reason) => { updates.push(['failed', reason]); } };
  const vars = { RUNNER_TEMP: root, PR_NUMBER: '7', CHECK_ID: '11', HEAD_SHA: 'a'.repeat(40), BASE_REF: 'main', SHOULD_SKIP: 'false', REVIEW_MODE: 'full',
    REVIEW_GENERATED: 'true', JOB_STATUS: 'success' };
  const old = Object.fromEntries(Object.keys(vars).map((key) => [key, process.env[key]]));
  Object.assign(process.env, vars);
  try {
    await new AsyncFunction('github', 'context', 'core', 'require', 'console', block('Post results', 'script'))(
      github, { repo: { owner: 'owner', repo: 'repo' } }, core, require, { log() {}, error() {} });
  } finally {
    for (const [key, value] of Object.entries(old)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    rmSync(root, { recursive: true, force: true });
  }
  return updates;
}

test('a PR merged during the review cancels the check and publishes nothing', async () => {
  assert.deepEqual(await postResultsWithPr(async () => ({ data: { state: 'closed', merged: true } })), [[11, 'cancelled', 'Review Cancelled']]);
});

test('a PR that moved during the review is superseded and publishes nothing; only an unchanged head fails the job', async () => {
  const summary = (moved) => `Superseded: the pull request moved during the review (${moved}); nothing was published. A new push or the review command reviews the current target.`;
  assert.deepEqual(await postResultsWithPr(async () => ({ data: { state: 'open', merged: false,
    head: { sha: 'f'.repeat(40) }, base: { ref: 'main' } } })), [[11, 'cancelled', 'Review Superseded']]);
  assert.deepEqual(await postResultsWithPr(async () => ({ data: { state: 'open', merged: false,
    head: { sha: 'a'.repeat(40) }, base: { ref: 'release' } } })),
    [['failed', summary('base main -> release')], [11, 'cancelled', 'Review Superseded']]);
});

test('a superseded identity error on the carry and post-processing paths reaches the superseded check', () => {
  const script = block('Post results', 'script');
  assert.equal(script.match(/error\?\.code (?:!==|===) 'review_superseded'[\s\S]{0,300}?supersede\(error\.moved, error\.headMoved\)/g)?.length, 2);
});

test('a failed PR lookup completes the check as failed', async () => {
  assert.deepEqual(await postResultsWithPr(async () => { throw new Error('lookup failed'); }),
    [['failed', 'Review post-processing failed; no trusted projection was completed.'], [11, 'failure', 'Review Error']]);
});

function block(name, key) {
  const lines = action.split('\n');
  const start = lines.findIndex((line) => line === `    - name: ${name}`);
  assert.notEqual(start, -1);
  const end = lines.findIndex((line, index) => index > start && line.startsWith('    - name: '));
  const step = lines.slice(start, end < 0 ? undefined : end);
  const marker = step.findIndex((line) => new RegExp(`^ +${key}: \\|$`).test(line));
  assert.notEqual(marker, -1);
  const indent = step[marker].search(/\S/) + 2;
  const body = [];
  for (const line of step.slice(marker + 1)) {
    if (line && !line.startsWith(' '.repeat(indent))) break;
    body.push(line.slice(indent));
  }
  return body.join('\n');
}

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function fixture(t, baseHasRules, trustedHasRules) {
  const root = mkdtempSync(join(tmpdir(), 'open-review-rollout-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  git(root, 'init', '-q');
  git(root, 'config', 'user.name', 'Test');
  git(root, 'config', 'user.email', 'test@example.test');
  mkdirSync(join(root, '.open-review'));
  writeFileSync(join(root, 'source.txt'), 'base\n');
  if (baseHasRules) writeFileSync(join(root, '.open-review/rules.md'), 'base rules\n');
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'base');
  const base = git(root, 'rev-parse', 'HEAD');
  if (trustedHasRules) {
    writeFileSync(join(root, '.open-review/rules.md'), 'trusted rules\n');
  } else {
    writeFileSync(join(root, 'source.txt'), 'trusted\n');
  }
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'trusted');
  const trusted = git(root, 'rev-parse', 'HEAD');
  git(root, 'remote', 'add', 'origin', root);
  const runner = root;
  mkdirSync(join(runner, 'open-review'));
  const output = join(root, 'output');
  writeFileSync(output, '');
  return { root, base, trusted, runner, output };
}

function runShell(source, cwd, env) {
  return spawnSync('bash', ['-euo', 'pipefail', '-c', source], {
    cwd, env: { ...process.env, ...env }, encoding: 'utf8',
  });
}

for (const [name, baseRules, trustedRules, baseRef, expected, source] of [
  ['default-branch base preferred', true, true, 'main', 'base rules\n', 'base'],
  ['non-default base ignored', true, true, 'release', 'trusted rules\n', 'default_branch'],
  ['default-branch fallback', false, true, 'main', 'trusted rules\n', 'default_branch'],
  ['missing on default branch fails closed', false, false, 'main', null, null],
]) {
  test(`hosted rule pack: ${name}`, (t) => {
    const f = fixture(t, baseRules, trustedRules);
    const result = runShell(block('Load trusted rule pack', 'run'), f.root, {
      BASE_SHA: f.base, HEAD_SHA: f.base, MERGE_BASE_SHA: f.base,
      BASE_REF: baseRef, DEFAULT_BRANCH: 'main', DEFAULT_BRANCH_SHA: f.trusted,
      TRUSTED_WORKFLOW_SHA: f.base, GITHUB_TOKEN: 'test-token',
      RULES_PATH: '.open-review/rules.md', RUNNER_TEMP: f.runner,
      GITHUB_OUTPUT: f.output,
    });
    assert.equal(result.status, expected === null ? 1 : 0, result.stderr);
    if (expected === null) {
      assert.match(result.stdout, /Rule pack.*does not exist/);
    } else {
      assert.equal(readFileSync(join(f.runner, 'open-review/rules.md'), 'utf8'), expected);
      assert.match(result.stdout, new RegExp(`Rule pack: .* @ ${expected.startsWith('base') ? f.base.slice(0, 8) : f.trusted.slice(0, 8)}`));
      assert.match(result.stdout, new RegExp(`source=${source}`));
    }
  });
}

async function commandOutputs(eventName, body, sinceInput = '') {
  const root = mkdtempSync(join(tmpdir(), 'open-review-command-'));
  try {
    mkdirSync(join(root, 'open-review'));
    const outputs = {};
    const core = { setOutput: (key, value) => { outputs[key] = value; }, setFailed: (reason) => { throw Error(reason); } };
    const context = {
      eventName, ref: 'refs/heads/main', repo: { owner: 'owner', repo: 'repo' },
      issue: eventName === 'issue_comment' ? { number: 7 } : {}, payload: {
        issue: { pull_request: {} }, comment: { body, author_association: 'MEMBER' },
        repository: { default_branch: 'main' },
      },
    };
    const github = { rest: { repos: { getBranch: async () => ({ data: {
      commit: { sha: 'c'.repeat(40) },
    } }) }, pulls: { get: async () => ({ data: {
      number: 7, head: { sha: 'a'.repeat(40), ref: 'feature', repo: { full_name: 'owner/repo' } },
      base: { sha: 'b'.repeat(40), ref: 'main' }, title: 'Test', user: { login: 'person', type: 'User' },
    } }) } } };
    const oldTemp = process.env.RUNNER_TEMP;
    const oldCommands = process.env.REVIEW_COMMANDS;
    const oldNumber = process.env.PR_NUMBER_INPUT;
    const oldSince = process.env.SINCE_SHA_INPUT;
    process.env.RUNNER_TEMP = root;
    process.env.SINCE_SHA_INPUT = sinceInput;
    process.env.REVIEW_COMMANDS = 'code-review,alias-review';
    process.env.PR_NUMBER_INPUT = '7';
    try { await new AsyncFunction('github', 'context', 'core', 'require', 'console', block('Get PR details', 'script'))(github, context, core, require, { log() {} }); }
    finally {
      if (oldTemp === undefined) delete process.env.RUNNER_TEMP; else process.env.RUNNER_TEMP = oldTemp;
      if (oldCommands === undefined) delete process.env.REVIEW_COMMANDS; else process.env.REVIEW_COMMANDS = oldCommands;
      if (oldNumber === undefined) delete process.env.PR_NUMBER_INPUT; else process.env.PR_NUMBER_INPUT = oldNumber;
      if (oldSince === undefined) delete process.env.SINCE_SHA_INPUT; else process.env.SINCE_SHA_INPUT = oldSince;
    }
    return outputs;
  } finally { rmSync(root, { recursive: true, force: true }); }
}

// Decision hosted-converge: the scope step on a head the authenticated projection
// settled at `settled` (by default `f.base`, on `main` at merge base `f.base`).
function settledScope(f, { head, settled = {}, lastReviewed = f.base, baseRef = 'main', event = 'issue_comment',
  force = 'false', reset = 'false', since = '', evidence = {} }) {
  writeFileSync(join(f.root, '.codex-ci/ledger-evidence.json'), JSON.stringify({
    priorProjection: { human_decisions: [], review_target: { head_sha: f.base, base_ref: 'main', merge_base_sha: f.base, ...settled } },
    modelReviewRequired: false, humanDecisions: [], evidenceChallenges: [], ...evidence,
  }));
  writeFileSync(f.output, '');
  const result = runShell(block('Determine review scope', 'run'), f.root, {
    BASE_REF: baseRef, BASE_SHA: f.base, HEAD_SHA: head, LAST_REVIEWED_SHA: lastReviewed,
    FORCE_FULL_REVIEW: force, RESET_STATE: reset, SINCE_SHA: since, EVENT_NAME: event, GITHUB_OUTPUT: f.output,
  });
  assert.equal(result.status, 0, result.stderr);
  return readFileSync(f.output, 'utf8');
}

// A review command on the settled head re-evaluates the prior findings; `full` and a
// manual run review the whole PR, as every command does once the head has moved.
for (const [event, body, unchanged] of [
  ['issue_comment', '/code-review', 'prior_findings'],
  ['issue_comment', '/code-review please review this', 'prior_findings'],
  ['issue_comment', '/code-review full', 'full'],
  ['issue_comment', '/alias-review', 'prior_findings'],
  ['issue_comment', '/alias-review full', 'full'],
  ['workflow_dispatch', '', 'full'],
]) {
  test(`explicit ${event} ${body || '(manual)'} on the settled head: ${unchanged}`, async (t) => {
    const outputs = await commandOutputs(event, body);
    assert.equal(outputs.trigger_rejected, undefined);
    assert.equal(outputs.default_branch, 'main');
    assert.equal(outputs.default_branch_sha, 'c'.repeat(40));
    const f = fixture(t, false, false);
    mkdirSync(join(f.root, '.codex-ci'));
    const scope = (head) => settledScope(f, { head, event, force: outputs.force_full_review,
      reset: outputs.reset_state, since: outputs.since_sha });
    assert.match(scope(f.base), new RegExp(`review_mode=${unchanged}\n`));
    assert.match(scope(f.trusted), /review_mode=full\n/);
  });
}

test('an owner event on the settled head re-evaluates the prior findings instead of a full review', (t) => {
  const f = fixture(t, false, false);
  mkdirSync(join(f.root, '.codex-ci'));
  assert.match(settledScope(f, { head: f.base, event: 'pull_request_target', evidence: { humanDecisions: [{ comment_id: 50 }] } }),
    /review_mode=prior_findings\n[^]*review_scope_reason=new_owner_event\n/);
});

// Independent review findings 1, 2 and 4: eligibility comes from the authenticated
// projection's head, base branch and merge base, not from --since or the legacy state.
test('prior_findings needs the authenticated projection on this head, base branch and merge base', (t) => {
  const f = fixture(t, false, false);
  mkdirSync(join(f.root, '.codex-ci'));
  // Settled at A (f.base); B (f.trusted) was pushed and `--since B` was requested.
  assert.doesNotMatch(settledScope(f, { head: f.trusted, since: f.trusted }), /review_mode=prior_findings/);
  // The PR was retargeted, or its merge base differs from the settlement's.
  assert.match(settledScope(f, { head: f.base, settled: { base_ref: 'release' } }),
    /review_mode=full\n[^]*review_scope_reason=explicit_review_requested\n/);
  assert.match(settledScope(f, { head: f.base, settled: { merge_base_sha: 'e'.repeat(40) } }), /review_mode=full\n/);
  assert.match(settledScope(f, { head: f.base, baseRef: 'release', event: 'pull_request_target',
    evidence: { humanDecisions: [{ comment_id: 50 }] } }), /review_mode=full\n[^]*review_scope_reason=new_owner_event\n/);
  // The legacy state comment still names A, but the projection settled B.
  assert.match(settledScope(f, { head: f.trusted, settled: { head_sha: f.trusted } }),
    /review_mode=prior_findings\n[^]*review_scope_reason=rerun_requested\n/);
});

test('automatic unchanged head may skip', (t) => {
  const f = fixture(t, false, false);
  mkdirSync(join(f.root, '.codex-ci'));
  writeFileSync(join(f.root, '.codex-ci/ledger-evidence.json'), JSON.stringify({
    priorProjection: {}, modelReviewRequired: false, humanDecisions: [], evidenceChallenges: [],
  }));
  const result = runShell(block('Determine review scope', 'run'), f.root, {
    BASE_SHA: f.base, HEAD_SHA: f.base, LAST_REVIEWED_SHA: f.base,
    FORCE_FULL_REVIEW: 'false', RESET_STATE: 'false', SINCE_SHA: '',
    EVENT_NAME: 'pull_request_target', GITHUB_OUTPUT: f.output,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(readFileSync(f.output, 'utf8'), /review_mode=skip/);
});

test('explicit --since retains incremental scope', async (t) => {
  const f = fixture(t, false, false);
  const outputs = await commandOutputs('issue_comment', `/code-review --since ${f.base}`);
  assert.equal(outputs.since_sha, f.base);
  mkdirSync(join(f.root, '.codex-ci'));
  writeFileSync(join(f.root, '.codex-ci/ledger-evidence.json'), JSON.stringify({
    priorProjection: {}, modelReviewRequired: false, humanDecisions: [], evidenceChallenges: [],
  }));
  const result = runShell(block('Determine review scope', 'run'), f.root, {
    BASE_SHA: f.base, HEAD_SHA: f.trusted, LAST_REVIEWED_SHA: '',
    FORCE_FULL_REVIEW: outputs.force_full_review, RESET_STATE: outputs.reset_state,
    SINCE_SHA: outputs.since_sha, EVENT_NAME: 'issue_comment', GITHUB_OUTPUT: f.output,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(readFileSync(f.output, 'utf8'), /review_mode=incremental/);
  assert.match(readFileSync(f.output, 'utf8'), /review_scope_reason=since_requested_sha/);
});

test('a manual run with since-sha retains incremental scope', async (t) => {
  const f = fixture(t, false, false);
  const outputs = await commandOutputs('workflow_dispatch', '', f.base);
  assert.equal(outputs.since_sha, f.base);
  mkdirSync(join(f.root, '.codex-ci'));
  writeFileSync(join(f.root, '.codex-ci/ledger-evidence.json'), JSON.stringify({
    priorProjection: {}, modelReviewRequired: false, humanDecisions: [], evidenceChallenges: [],
  }));
  const result = runShell(block('Determine review scope', 'run'), f.root, {
    BASE_SHA: f.base, HEAD_SHA: f.trusted, LAST_REVIEWED_SHA: '',
    FORCE_FULL_REVIEW: outputs.force_full_review, RESET_STATE: outputs.reset_state,
    SINCE_SHA: outputs.since_sha, EVENT_NAME: 'workflow_dispatch', GITHUB_OUTPUT: f.output,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(readFileSync(f.output, 'utf8'), /review_mode=incremental/);
  assert.match(readFileSync(f.output, 'utf8'), /review_scope_reason=since_requested_sha/);
});

test('a manual run with since-sha still reviews in full without a prior v4 ledger', async (t) => {
  const f = fixture(t, false, false);
  const outputs = await commandOutputs('workflow_dispatch', '', f.base);
  mkdirSync(join(f.root, '.codex-ci'));
  writeFileSync(join(f.root, '.codex-ci/ledger-evidence.json'), JSON.stringify({
    priorProjection: null, modelReviewRequired: false, humanDecisions: [], evidenceChallenges: [],
  }));
  const result = runShell(block('Determine review scope', 'run'), f.root, {
    BASE_SHA: f.base, HEAD_SHA: f.trusted, LAST_REVIEWED_SHA: '',
    FORCE_FULL_REVIEW: outputs.force_full_review, RESET_STATE: outputs.reset_state,
    SINCE_SHA: outputs.since_sha, EVENT_NAME: 'workflow_dispatch', GITHUB_OUTPUT: f.output,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(readFileSync(f.output, 'utf8'), /review_mode=full/);
});

test('a manual run refuses a since-sha that is not a full commit SHA', async () => {
  await assert.rejects(commandOutputs('workflow_dispatch', '', 'abc1234'), /since-sha must be a full commit SHA/);
});

test('since-sha is ignored outside manual runs', async () => {
  const outputs = await commandOutputs('issue_comment', '/code-review', 'b'.repeat(40));
  assert.equal(outputs.since_sha, '');
});

test('a merge from the base branch after the last pass makes a full review', (t) => {
  const f = fixture(t, false, false);
  git(f.root, 'checkout', '-qb', 'pr', f.base);
  writeFileSync(join(f.root, 'pr.txt'), 'one\n');
  git(f.root, 'add', '.');
  git(f.root, 'commit', '-qm', 'pr one');
  const reviewed = git(f.root, 'rev-parse', 'HEAD');
  writeFileSync(join(f.root, 'pr.txt'), 'two\n');
  git(f.root, 'commit', '-qam', 'pr two');
  const pushed = git(f.root, 'rev-parse', 'HEAD');
  git(f.root, 'merge', '-q', '--no-edit', f.trusted);
  const merged = git(f.root, 'rev-parse', 'HEAD');
  mkdirSync(join(f.root, '.codex-ci'));
  writeFileSync(join(f.root, '.codex-ci/ledger-evidence.json'), JSON.stringify({
    priorProjection: {}, modelReviewRequired: false, humanDecisions: [], evidenceChallenges: [],
  }));
  const scope = (head) => {
    writeFileSync(f.output, '');
    const result = runShell(block('Determine review scope', 'run'), f.root, {
      BASE_SHA: f.trusted, HEAD_SHA: head, LAST_REVIEWED_SHA: reviewed,
      FORCE_FULL_REVIEW: 'false', RESET_STATE: 'false', SINCE_SHA: '',
      EVENT_NAME: 'pull_request_target', GITHUB_OUTPUT: f.output,
    });
    assert.equal(result.status, 0, result.stderr);
    return readFileSync(f.output, 'utf8');
  };
  assert.match(scope(pushed), /review_mode=incremental\n[^]*review_scope_reason=since_last_review/);
  assert.match(scope(merged), /review_mode=full\n[^]*review_scope_reason=merge_base_moved/);
});

test('after a merge from the base branch, only the files whose own change differs are reviewed', (t) => {
  const f = fixture(t, false, false);
  const runnerTemp = mkdtempSync(join(tmpdir(), 'open-review-moved-base-'));
  t.after(() => rmSync(runnerTemp, { recursive: true, force: true }));
  cpSync(resolve(__dirname, '../engine'), join(runnerTemp, 'open-review/engine'), { recursive: true });
  const write = (files) => {
    for (const [file, text] of Object.entries(files)) writeFileSync(join(f.root, file), text);
    git(f.root, '--literal-pathspecs', 'add', ...Object.keys(files));
    git(f.root, 'commit', '-qm', 'change');
    return git(f.root, 'rev-parse', 'HEAD');
  };
  git(f.root, 'checkout', '-qb', 'pr', f.base);
  const reviewed = write({ 'kept.txt': 'kept\n', '[id].txt': 'one\n' });
  git(f.root, 'merge', '-q', '--no-edit', f.trusted);
  const merged = git(f.root, 'rev-parse', 'HEAD');
  const edited = write({ '[id].txt': 'two\n' });
  mkdirSync(join(f.root, '.codex-ci'));
  const run = (head, reviewTarget, sinceSha = '') => {
    writeFileSync(f.output, '');
    rmSync(join(runnerTemp, 'open-review/scope-files.txt'), { force: true });
    writeFileSync(join(f.root, '.codex-ci/ledger-evidence.json'), JSON.stringify({
      priorProjection: { review_target: reviewTarget }, modelReviewRequired: false, humanDecisions: [], evidenceChallenges: [],
    }));
    const env = { RUNNER_TEMP: runnerTemp, HEAD_SHA: head, GITHUB_TOKEN: '', GITHUB_OUTPUT: f.output };
    const result = runShell(block('Determine review scope', 'run'), f.root, { ...env,
      BASE_REF: 'main', BASE_SHA: f.trusted, LAST_REVIEWED_SHA: reviewed, FORCE_FULL_REVIEW: 'false', RESET_STATE: 'false',
      SINCE_SHA: sinceSha, EVENT_NAME: 'pull_request_target' });
    assert.equal(result.status, 0, result.stderr);
    const outputs = Object.fromEntries(readFileSync(f.output, 'utf8').trim().split('\n').map((line) => line.split(/=(.*)/s).slice(0, 2)));
    const diff = runShell(block('Generate diff', 'run'), f.root, { ...env, DIFF_BASE_SHA: outputs.diff_base_sha,
      MERGE_BASE_SHA: outputs.merge_base_sha, REVIEW_MODE: outputs.review_mode });
    assert.equal(diff.status, 0, diff.stderr);
    return [outputs.review_mode, outputs.review_scope_reason, outputs.diff_base_sha,
      readFileSync(join(f.root, '.codex-ci/changed-files.txt'), 'utf8').trim().split('\n')];
  };
  const settled = { head_sha: reviewed, base_ref: 'main', merge_base_sha: f.base };
  assert.deepEqual(run(edited, settled), ['incremental', 'since_last_review_base_moved', f.trusted, ['[id].txt']]);
  assert.match(readFileSync(join(f.root, '.codex-ci/pr-diff.patch'), 'utf8'), /\+two/);
  assert.deepEqual(run(merged, settled), ['prior_findings', 'same_change_base_moved', f.trusted, ['[id].txt', 'kept.txt']]);
  assert.deepEqual(run(edited, settled, reviewed).slice(0, 2), ['full', 'merge_base_moved'], '--since keeps its scope');
  // Without a settlement of the last reviewed head on this base branch, or its base, the whole PR is reviewed.
  for (const target of [{ ...settled, head_sha: f.base }, { ...settled, base_ref: 'release' }, { ...settled, merge_base_sha: 'd'.repeat(40) }]) {
    assert.deepEqual(run(edited, target), ['full', 'merge_base_moved', f.trusted, ['[id].txt', 'kept.txt']]);
  }
});

test('incremental and prior-findings reviews start no focused or rules workers', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'open-review-action-incremental-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, '.codex-ci'));
  mkdirSync(join(root, 'open-review'));
  writeFileSync(join(root, 'open-review/rules.md'), 'review rules\n');
  mkdirSync(join(root, 'bin'));
  writeFileSync(join(root, 'bin/node'), '#!/usr/bin/env bash\nprintf "%s rules=%s\\n" "$*" "$RULES_WORKER" > "$NODE_RECORD.tmp"\nmv "$NODE_RECORD.tmp" "$NODE_RECORD"\n', { mode: 0o755 });
  const record = join(root, 'node-call');
  const env = { PATH: `${join(root, 'bin')}:${process.env.PATH}`, RUNNER_TEMP: root, FOCUSED_WORKERS: 'auto',
    RULES_WORKER: 'true', DIFF_BASE_SHA: 'a'.repeat(40), NODE_RECORD: record };
  for (const [mode, expected] of [
    ['incremental', /focused-workers\.cjs run 0 a{40} .* rules=false\n$/],
    ['prior_findings', /focused-workers\.cjs run 0 a{40} .* rules=false\n$/],
    ['full', /focused-workers\.cjs run auto a{40} .* rules=true\n$/],
  ]) {
    rmSync(record, { force: true });
    for (const name of ['exit', 'started', 'pid', 'log']) rmSync(join(root, `open-review/focused-workers.${name}`), { force: true });
    assert.equal(runShell(block('Start focused workers', 'run'), root, { ...env, REVIEW_MODE: mode }).status, 0);
    const began = Date.now();
    while (!existsSync(record) && Date.now() - began < 5000) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    assert.match(readFileSync(record, 'utf8'), expected);
  }
});

test('the hosted review level follows the PR paths and the triage, and reaches every model consumer', (t) => {
  const f = fixture(t, false, false);
  const runnerTemp = mkdtempSync(join(tmpdir(), 'open-review-parent-temp-'));
  t.after(() => rmSync(runnerTemp, { recursive: true, force: true }));
  cpSync(resolve(__dirname, '../engine'), join(runnerTemp, 'open-review/engine'), { recursive: true });
  git(f.root, 'checkout', '-qb', 'pr', f.base);
  writeFileSync(join(f.root, 'view.tsx'), 'view\n');
  git(f.root, 'add', 'view.tsx');
  git(f.root, 'commit', '-qm', 'ui');
  const standard = git(f.root, 'rev-parse', 'HEAD');
  mkdirSync(join(f.root, 'db/migrations'), { recursive: true });
  writeFileSync(join(f.root, 'db/migrations/0002.sql'), 'select 1;\n');
  git(f.root, 'add', 'db');
  git(f.root, 'commit', '-qm', 'migration');
  const risky = git(f.root, 'rev-parse', 'HEAD');
  writeFileSync(join(runnerTemp, 'open-review/pr-body.txt'), 'Adds a view.\n');
  const model = (head, input) => {
    writeFileSync(f.output, '');
    // No provider: the triage call fails and the PR gets the high level.
    const result = runShell(block('Resolve review level', 'run'), f.root, {
      PARENT_MODEL: input, RULES_PATH: '.open-review/rules.md', PR_TITLE: 'A view', HEAD_SHA: head, MERGE_BASE_SHA: f.base, RUNNER_TEMP: runnerTemp,
      GITHUB_OUTPUT: f.output, PROVIDER_BASE_URL: '', PROVIDER_ENV_KEY: '',
    });
    assert.equal(result.status, 0, result.stderr);
    return readFileSync(f.output, 'utf8');
  };
  assert.equal(model(standard, 'auto'),
    'level=model-high\nmodel=gpt-6.1-sol\nreasoning=high\nworkers=0\nrules_worker=true\nhelpers=true\n');
  assert.equal(model(risky, 'auto'),
    'level=floor-high\nmodel=gpt-6.3-astra\nreasoning=\nworkers=2\nrules_worker=true\nhelpers=true\n');
  assert.equal(model(standard, 'gpt-6-astra'), 'model=gpt-6-astra\nlevel=configured\nhelpers=true\n');
  assert.match(action, /\n  parent-model:\n[\s\S]*?\n    default: auto\n/);
  assert.equal(action.match(/steps\.parent\.outputs\.model/g).length, 4);
  for (const output of ['reasoning', 'workers', 'rules_worker', 'helpers']) {
    assert.ok(action.includes(`steps.parent.outputs.${output}`), output);
  }
  assert.ok(action.indexOf('    - name: Resolve review level') < action.indexOf('    - name: Restore prior review session'));
});

test('the parent opens at most two child threads, hosted and local', () => {
  const local = readFileSync(resolve(__dirname, '../engine/run-local.sh'), 'utf8');
  for (const text of [action, local]) {
    assert.doesNotMatch(text, /max_concurrent_threads_per_session=(?!2')/);
    assert.match(text, /max_concurrent_threads_per_session=2'/);
  }
});

// Model metadata with `multi_agent_version` exposes the agent tools whatever
// features.multi_agent_v2 says; agents.enabled=false removes them.
test('every parent Codex invocation turns the agent tools off with the helpers, hosted and local', () => {
  const local = readFileSync(resolve(__dirname, '../engine/run-local.sh'), 'utf8');
  const invocations = (text, start) => text.split(start).slice(1).map((rest) => rest.split('- < .codex-ci/review-prompt.md')[0]);
  const blocks = [
    ...invocations(local, 'run_codex_exec \\\n'),
    ...invocations(action, 'codex "${CODEX_MODE_ARGS[@]}" \\\n'),
  ];
  assert.equal(blocks.length, 3);
  for (const block of blocks) {
    assert.match(block, /-c "features\.multi_agent_v2\.enabled=\$REVIEW_HELPERS" \\\n\s+-c "agents\.enabled=\$REVIEW_HELPERS" \\\n/);
  }
});

// A parent on Codex's fallback model metadata never publishes or settles a review, hosted and local.
test('a parent that ran on fallback model metadata fails the review, hosted and local', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'open-review-fallback-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const log = join(root, 'codex-output.json');
  // The event Codex 0.169.1 writes to its --json stream for a model it has no metadata for.
  const fallback = (model) => `{"type":"item.completed","item":{"id":"item_0","type":"error","message":"Model metadata for \`${model}\` not found. Defaulting to fallback metadata; this can degrade performance and cause issues."}}\n`;
  const hostedScript = block('Run Codex', 'run');
  const hosted = hostedScript.slice(hostedScript.indexOf('PARENT_FALLBACK_METADATA=false'),
    hostedScript.indexOf('\nfi\n', hostedScript.indexOf('PARENT_FALLBACK_METADATA=false')) + 4) + 'echo "$PARENT_FALLBACK_METADATA"';
  const localScript = readFileSync(resolve(__dirname, '../engine/run-local.sh'), 'utf8');
  const start = localScript.indexOf("# A parent that ran on Codex's fallback model metadata");
  const local = localScript.slice(start, localScript.indexOf('\nfi\n', start) + 4);
  const warning = 'Model metadata for `model-a` not found. Defaulting to fallback metadata; this can degrade performance and cause issues.';
  // Quotes of the warning in a reviewed patch or an agent message are not Codex's own error event.
  const commandOutput = `${JSON.stringify({ type: 'item.completed', item: { id: 'item_1', type: 'command_execution', aggregated_output: `+ ${warning}` } })}\n`;
  const agentMessage = `${JSON.stringify({ type: 'item.completed', item: { id: 'item_2', type: 'agent_message', text: warning } })}\n`;
  for (const [body, model, fails] of [[fallback('model-a'), 'model-a', true], [`stderr line\n${fallback('model-a')}`, 'model-a', true],
    [fallback('model-b'), 'model-a', false], ['', 'model-a', false], [commandOutput, 'model-a', false], [agentMessage, 'model-a', false],
    [`${warning}\n`, 'model-a', false]]) {
    writeFileSync(log, body);
    const env = { CODEX_MODEL: model, REVIEW_TMP: root, CODEX_LOG: log, RUN_DIR: root };
    assert.equal(runShell(hosted, root, env).stdout.trim(), String(fails), `hosted ${model} ${body}`);
    const result = runShell(local, root, env);
    assert.equal(result.status, fails ? 1 : 0, `local ${model} ${body}`);
    if (fails) assert.match(result.stderr, /ran the parent model model-a on fallback model metadata/);
  }
});

test('every parent Codex invocation drops the skill list, hosted and local', () => {
  const local = readFileSync(resolve(__dirname, '../engine/run-local.sh'), 'utf8');
  // From the Codex command to its prompt on stdin; children share this session's config.
  const invocations = (text, start) => text.split(start).slice(1).map((rest) => rest.split('- < .codex-ci/review-prompt.md')[0]);
  const blocks = [
    ...invocations(local, 'run_codex_exec \\\n'),
    ...invocations(action, 'codex "${CODEX_MODE_ARGS[@]}" \\\n'),
  ];
  assert.equal(blocks.length, 3, 'two local invocations (raw stream or not) and one hosted');
  for (const block of blocks) {
    assert.match(block, /--strict-config/);
    assert.match(block, /-c 'skills\.include_instructions=false' \\\n/);
    assert.doesNotMatch(block, /sleep_tool/);
  }
});

test('hosted prompt handles a multibyte character across the 4000-byte limit', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'open-review-body-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const reviewTmp = join(root, 'open-review');
  mkdirSync(reviewTmp);
  cpSync(resolve(__dirname, '../engine'), join(reviewTmp, 'engine'), { recursive: true });
  cpSync(resolve(__dirname, '../examples/rules.md'), join(reviewTmp, 'rules.md'));
  writeFileSync(join(reviewTmp, 'pr-body.txt'), 'a'.repeat(3998) + '—');
  mkdirSync(join(root, '.codex-ci'));
  const result = runShell(block('Build review prompt', 'run'), root, {
    RUNNER_TEMP: root, PARENT_MODEL: 'parent', CHILD_MODEL: 'child',
    PR_NUMBER: '7', PR_TITLE: 'Test', BASE_REF: 'main', HEAD_REF: 'feature',
    REVIEW_MODE: 'full', REVIEW_SCOPE_REASON: 'test', COMMIT_RANGE: '',
    COMMIT_COUNT: '0', DIFF_BASE_SHA: '', MERGE_BASE_SHA: '', HEAD_SHA: '',
  });
  assert.equal(result.status, 0, result.stderr);
  const prompt = readFileSync(join(root, '.codex-ci/review-prompt.md'), 'utf8');
  assert.ok(prompt.includes('a'.repeat(3998)));
  assert.ok(!prompt.includes('a'.repeat(3998) + '—'));
});

test('hosted prompt handles a 50000-character CJK description', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'open-review-body-large-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const reviewTmp = join(root, 'open-review');
  mkdirSync(reviewTmp);
  cpSync(resolve(__dirname, '../engine'), join(reviewTmp, 'engine'), { recursive: true });
  cpSync(resolve(__dirname, '../examples/rules.md'), join(reviewTmp, 'rules.md'));
  writeFileSync(join(reviewTmp, 'pr-body.txt'), '界'.repeat(50000));
  mkdirSync(join(root, '.codex-ci'));
  const result = runShell(block('Build review prompt', 'run'), root, {
    RUNNER_TEMP: root, PARENT_MODEL: 'parent', CHILD_MODEL: 'child',
    PR_NUMBER: '7', PR_TITLE: 'Test', BASE_REF: 'main', HEAD_REF: 'feature',
    REVIEW_MODE: 'full', REVIEW_SCOPE_REASON: 'test', COMMIT_RANGE: '',
    COMMIT_COUNT: '0', DIFF_BASE_SHA: '', MERGE_BASE_SHA: '', HEAD_SHA: '',
  });
  assert.equal(result.status, 0, result.stderr);
  const prompt = readFileSync(join(root, '.codex-ci/review-prompt.md'), 'utf8');
  assert.ok(prompt.includes('界'.repeat(1333)));
  assert.ok(!prompt.includes('界'.repeat(1334)));
});

for (const [name, baseRules, trustedRules, expected] of [
  ['base preferred', true, true, 'base rules\n'],
  ['non-default base ignored', true, true, 'trusted rules\n'],
  ['trusted default-branch fallback', false, true, 'trusted rules\n'],
  ['missing in both fails closed', false, false, null],
  ['large CJK body', true, true, 'base rules\n'],
]) {
  test(`local rule pack: ${name}`, (t) => {
    const f = fixture(t, baseRules, trustedRules);
    const engineRepo = mkdtempSync(join(tmpdir(), 'open-review-engine-'));
    t.after(() => rmSync(engineRepo, { recursive: true, force: true }));
    cpSync(resolve(__dirname, '../engine'), join(engineRepo, 'engine'), { recursive: true });
    git(engineRepo, 'init', '-q', '-b', 'main');
    git(engineRepo, 'config', 'user.name', 'Test');
    git(engineRepo, 'config', 'user.email', 'test@example.test');
    git(engineRepo, 'add', '.');
    git(engineRepo, 'commit', '-qm', 'engine');
    git(engineRepo, 'remote', 'add', 'origin', engineRepo);

    const bin = join(f.root, 'bin');
    mkdirSync(bin);
    const pr = {
      number: 7, title: 'Test', body: name === 'base preferred' ? 'a'.repeat(3998) + '—' : name === 'large CJK body' ? '界'.repeat(50000) : 'description', baseRefName: name === 'non-default base ignored' ? 'release' : 'main',
      headRefName: 'feature', baseRefOid: f.base, headRefOid: f.base,
      headRepository: { nameWithOwner: 'owner/repo' }, url: 'https://example.test/pr/7',
    };
    const gh = `#!/bin/sh
if [ "$1 $2" = "pr view" ]; then cat '${join(f.root, 'pr.json')}'; exit 0; fi
if [ "$1 $2" = "repo view" ]; then
  case "$*" in *defaultBranchRef*) echo main;; *) echo owner/repo;; esac
  exit 0
fi
if [ "$1" = api ]; then
  case "$2" in repos/owner/repo/git/ref/*) echo '${f.trusted}';; *) echo '[]';; esac
  exit 0
fi
exit 1
`;
    writeFileSync(join(f.root, 'pr.json'), JSON.stringify(pr));
    writeFileSync(join(bin, 'gh'), gh, { mode: 0o755 });
    const result = spawnSync('bash', [join(engineRepo, 'engine/run-local.sh'), '--pr', '7',
      '--rules', '.open-review/rules.md', '--prepare-only', '--allow-modified-runner'], {
      cwd: f.root,
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      encoding: 'utf8',
    });
    assert.equal(result.status, expected === null ? 1 : 0, `${result.stdout}\n${result.stderr}`);
    if (expected === null) assert.match(result.stderr, /failed to stage rule pack/);
    else {
      const promptDir = result.stdout.match(/Run dir: (.+)/)?.[1];
      assert.ok(promptDir, result.stdout);
      assert.equal(readFileSync(join(promptDir, 'review-prompts/rules.md'), 'utf8'), expected);
      assert.match(result.stdout, new RegExp(`Rule pack ref: ${(expected.startsWith('base') ? f.base : f.trusted).slice(0, 7)}.*source=${expected.startsWith('base') ? 'base' : 'trusted_default_branch'}`));
      if (name === 'base preferred') {
        const prompt = readFileSync(join(promptDir, 'worktree/.codex-ci/review-prompt.md'), 'utf8');
        assert.ok(prompt.includes('a'.repeat(3998)));
        assert.ok(!prompt.includes('a'.repeat(3998) + '—'));
      }
      if (name === 'large CJK body') {
        const prompt = readFileSync(join(promptDir, 'worktree/.codex-ci/review-prompt.md'), 'utf8');
        assert.ok(prompt.includes('界'.repeat(1333)));
        assert.ok(!prompt.includes('界'.repeat(1334)));
      }
    }
  });
}

// A run that ends before settling must not leave its worktree behind, unless the worktree isn't exactly as
// the run created it. Each case is a real run that fails after its worktree exists: without a Codex credential
// (before the engine writes .codex-ci), or with a Codex that does `work` in the worktree and fails with
// status 3. Only the parent runs Codex (no focused or rules workers). `setup` configures the repository first: `hooks`
// installs hooks and a filter that must not run while the engine creates, checks or removes its worktree.
const commit = 'git -c user.name=t -c user.email=t@t commit -q --allow-empty -m x';
for (const { name, work = ':', setup = null, credential = true, prepare = false, workers = false, kept = null, moved = null, before = null } of [
  { name: 'removed when clean, before the engine writes .codex-ci', credential: false },
  { name: 'kept, with its .codex-ci, for a prepared reproduction', prepare: true, kept: '.codex-ci/review-prompt.md' },
  { name: 'removed after a failed review, its .codex-ci moved to the run directory', moved: 'review-prompt.md' },
  { name: 'removed after a failed review with focused and rules workers', workers: true, moved: 'focused-workers.json' },
  { name: 'kept with a file the engine never writes in .codex-ci', work: 'echo work > .codex-ci/notes.txt', kept: '.codex-ci/notes.txt' },
  { name: 'removed without running a hook', setup: 'hooks', moved: 'review-prompt.md' },
  { name: 'kept, without running its clean filter, when a Git filter applies', setup: 'filter', kept: 'source.txt' },
  { name: 'kept with an untracked file', work: 'echo work > notes.txt', kept: 'notes.txt' },
  { name: 'kept with an ignored file', work: 'echo work > local.env', kept: 'local.env' },
  { name: 'kept with a tracked edit', work: 'echo edit >> source.txt', kept: 'source.txt' },
  { name: 'kept with a tracked file only touched', work: 'touch source.txt', kept: 'source.txt' },
  { name: 'kept with an edit hidden by assume-unchanged',
    work: 'git update-index --assume-unchanged source.txt && echo edit >> source.txt', kept: 'source.txt' },
  { name: 'kept with an edit hidden by skip-worktree',
    work: 'git update-index --skip-worktree source.txt && echo edit >> source.txt', kept: 'source.txt' },
  { name: 'kept with a file differing only in case while Git ignores case', setup: 'ignore case',
    work: 'echo work > Source.txt', kept: 'Source.txt' },
  { name: 'kept after a commit and a reset back to the reviewed head',
    work: `${commit} && git reset -q --hard HEAD~1 && [ "$(git rev-parse HEAD)" = "$REVIEWED" ]`, kept: '.git' },
  { name: 'kept with ORIG_HEAD naming a commit after its reflog entry expired',
    work: 'made="$(git -c user.name=t -c user.email=t@t commit-tree -p HEAD -m x "HEAD^{tree}")" && ' +
      'git reset -q --soft "$made" && git reset -q --soft "$REVIEWED" && git reflog expire --expire-unreachable=now HEAD && ' +
      '[ "$(git reflog --format=%H HEAD | wc -l)" -eq 1 ] && [ "$(git rev-parse ORIG_HEAD)" = "$made" ]', kept: '.git' },
  { name: 'kept with a change only staged',
    work: 'oid="$(echo personal | git hash-object -w --stdin)" && git update-index --add --cacheinfo 100644,"$oid",staged.txt',
    kept: '.git' },
  { name: 'kept with a file removed from the index only', work: 'git rm -q --cached source.txt', kept: 'source.txt' },
  { name: 'kept when moved away and replaced by a link', work: 'cd .. && mv worktree moved && ln -s "$PWD/moved" worktree',
    kept: 'source.txt' },
  { name: 'kept with a worktree-private ref',
    work: 'git update-ref refs/worktree/saved "$(git -c user.name=t -c user.email=t@t commit-tree -p HEAD -m x "HEAD^{tree}")"',
    kept: '.git' },
  { name: 'kept when replaced by a copy', work: 'cd .. && mv worktree original && cp -a original worktree', kept: 'source.txt' },
  { name: 'kept after checking out a new commit and back, which only the reflog names',
    work: 'made="$(git -c user.name=t -c user.email=t@t commit-tree -p HEAD -m x "HEAD^{tree}")" && ' +
      'git checkout -q --detach "$made" && git checkout -q --detach "$REVIEWED"', kept: '.git' },
  { name: 'removed after a gc in another checkout rewrote its reflog in another form',
    work: 'cd "$(git rev-parse --path-format=absolute --git-common-dir)/.." && git gc -q && ' +
      'grep -q "$(printf "\\t")" "$(git rev-parse --path-format=absolute --git-common-dir)/worktrees/worktree/logs/HEAD"',
    moved: 'review-prompt.md' },
  { name: 'kept after checking out a new commit and back, once reflog expiry dropped those entries',
    work: 'made="$(git -c user.name=t -c user.email=t@t commit-tree -p HEAD -m x "HEAD^{tree}")" && ' +
      'git checkout -q --detach "$made" && git checkout -q --detach "$REVIEWED" && ' +
      '(cd "$(git rev-parse --path-format=absolute --git-common-dir)/.." && git reflog expire --expire-unreachable=now --all) && ' +
      '[ "$(git reflog --format=%H HEAD | wc -l)" -eq 1 ]', kept: '.git' },
  { name: 'kept when its reflog lost its last newline',
    work: 'truncate -s -1 "$(git rev-parse --absolute-git-dir)/logs/HEAD"', kept: '.git' },
  { name: 'kept when its reflog gained a blank line', work: 'echo >> "$(git rev-parse --absolute-git-dir)/logs/HEAD"', kept: '.git' },
  { name: 'kept when checking out also wrote a file', setup: 'checkout side effect', kept: 'extra.txt' },
  { name: 'kept when checking out also wrote .codex-ci, which setup moves aside', setup: 'checkout scratch',
    kept: 'source.txt', before: 'notes.txt' },
]) {
  test(`local run worktree after a failed run: ${name}`, (t) => {
    const f = fixture(t, true, true);
    const engineRepo = mkdtempSync(join(tmpdir(), 'open-review-engine-'));
    t.after(() => rmSync(engineRepo, { recursive: true, force: true }));
    cpSync(resolve(__dirname, '../engine'), join(engineRepo, 'engine'), { recursive: true });
    git(engineRepo, 'init', '-q', '-b', 'main');
    git(engineRepo, 'config', 'user.name', 'Test');
    git(engineRepo, 'config', 'user.email', 'test@example.test');
    git(engineRepo, 'add', '.');
    git(engineRepo, 'commit', '-qm', 'engine');
    git(engineRepo, 'remote', 'add', 'origin', engineRepo);

    const bin = join(f.root, 'bin');
    mkdirSync(bin);
    writeFileSync(join(f.root, 'pr.json'), JSON.stringify({
      number: 7, title: 'Test', body: 'description', baseRefName: 'main', headRefName: 'feature',
      baseRefOid: f.base, headRefOid: f.trusted, headRepository: { nameWithOwner: 'owner/repo' },
      url: 'https://example.test/pr/7',
    }));
    writeFileSync(join(bin, 'gh'), `#!/bin/sh
if [ "$1 $2" = "pr view" ]; then cat '${join(f.root, 'pr.json')}'; exit 0; fi
if [ "$1 $2" = "repo view" ]; then
  case "$*" in *defaultBranchRef*) echo main;; *) echo owner/repo;; esac
  exit 0
fi
if [ "$1" = api ]; then
  case "$2" in repos/owner/repo/git/ref/*) echo '${f.trusted}';; *) echo '[]';; esac
  exit 0
fi
exit 1
`, { mode: 0o755 });
    // Reports the pinned version; a review it is asked to run does `work` in the worktree, then fails.
    const ran = join(f.root, 'codex-ran');
    const worked = join(f.root, 'codex-worked');
    writeFileSync(join(bin, 'codex'), `#!/bin/sh
[ "$1" = --version ] && { echo "codex-cli 9.9.9"; exit 0; }
echo ran >> '${ran}'
REVIEWED='${f.trusted}'
case "$PWD" in */worktree) if ${work}; then echo ok >> '${worked}'; fi;; esac
exit 3
`, { mode: 0o755 });
    mkdirSync(join(f.root, '.git/info'), { recursive: true });
    writeFileSync(join(f.root, '.git/info/exclude'), '*.env\n');
    const ranOutsideCreation = join(f.root, 'hook-or-filter-ran');
    if (setup === 'hooks') {
      // Each would leave the worktree holding something of its own, so the cleanup would keep it.
      for (const hook of ['post-checkout', 'post-index-change']) {
        writeFileSync(join(f.root, '.git/hooks', hook), `#!/bin/sh
case "$PWD" in */worktree) echo ${hook} >> '${ranOutsideCreation}'; echo hooked > local.env;; esac
`, { mode: 0o755 });
      }
    }
    if (setup === 'filter') {
      // Checking out needs the smudge filter; once Codex ran, nothing may run the clean filter.
      writeFileSync(join(f.root, '.git/info/attributes'), 'source.txt filter=probe\n');
      git(f.root, 'config', 'filter.probe.smudge', 'cat');
      git(f.root, 'config', 'filter.probe.clean', `sh -c 'if [ -e "${ran}" ]; then echo clean >> "${ranOutsideCreation}"; echo filtered > local.env; fi; cat'`);
    }
    if (setup === 'ignore case') git(f.root, 'config', 'core.ignoreCase', 'true');
    if (setup === 'checkout side effect' || setup === 'checkout scratch') {
      writeFileSync(join(f.root, '.git/info/attributes'), 'source.txt filter=side\n');
      git(f.root, 'config', 'filter.side.smudge', setup === 'checkout scratch'
        ? "sh -c 'mkdir -p .codex-ci && echo side > .codex-ci/notes.txt; cat'" : "sh -c 'echo side > extra.txt; cat'");
    }
    const codexHome = join(f.root, 'codex-home');
    mkdirSync(codexHome);
    if (credential) writeFileSync(join(codexHome, 'auth.json'), '{}');
    const result = spawnSync('bash', [join(engineRepo, 'engine/run-local.sh'), '--pr', '7',
      '--rules', '.open-review/rules.md', '--allow-modified-runner',
      '--focused-workers', workers ? '1' : '0', '--rules-worker', workers ? 'true' : 'false',
      ...(prepare ? ['--prepare-only'] : [])], {
      cwd: f.root,
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CODEX_HOME: codexHome, CODEX_CLI_VERSION: '9.9.9' },
      encoding: 'utf8',
    });
    const output = `${result.stdout}\n${result.stderr}`;
    if (prepare) {
      assert.equal(result.status, 0, output);
      assert.ok(!existsSync(ran), output);
    } else if (credential) {
      assert.equal(result.status, 3, output);
      if (workers) assert.ok(readFileSync(ran, 'utf8').split('\n').length > 2, output);
      else {
        assert.equal(readFileSync(ran, 'utf8'), 'ran\n', output);
        assert.equal(readFileSync(worked, 'utf8'), 'ok\n', output);
      }
    } else {
      assert.notEqual(result.status, 0, output);
      assert.match(result.stderr, /auth\.json not found/);
    }
    const runDir = result.stdout.match(/Run dir: (.+)/)?.[1];
    assert.ok(runDir, result.stdout);
    const worktree = join(runDir, 'worktree');
    const registered = git(f.root, 'worktree', 'list', '--porcelain').includes(`worktree ${worktree}\n`);
    if (kept) {
      assert.ok(existsSync(join(worktree, kept)), output);
      assert.ok(existsSync(join(worktree, '.codex-ci/review-prompt.md')), output);
      assert.ok(registered);
      if (prepare) assert.doesNotMatch(result.stderr, /kept worktree/);
      else assert.match(result.stderr, /kept worktree/);
    } else {
      assert.ok(!existsSync(worktree), output);
      assert.ok(!registered);
    }
    if (moved) assert.ok(existsSync(join(runDir, 'codex-ci', moved)), output);
    if (workers) assert.ok(existsSync(join(runDir, 'codex-ci', 'focused-worker-0.stderr.log')), output);
    if (before) assert.equal(readFileSync(join(runDir, 'codex-ci-before-run', before), 'utf8'), 'side\n', output);
    assert.ok(!existsSync(ranOutsideCreation), existsSync(ranOutsideCreation) ? readFileSync(ranOutsideCreation, 'utf8') : '');
  });
}

// A run's cleanup keeps the worktree when .codex-ci holds a name the engine doesn't write, so every name its
// steps write there must be in scratch-files.cjs, and its JavaScript writers take theirs from that module.
test('every file the engine names in .codex-ci is one scratch-files.cjs lists', () => {
  const { isEngineFile } = require('../engine/scratch-files.cjs');
  const engine = resolve(__dirname, '../engine');
  const sources = ['run-local.sh', ...require('node:fs').readdirSync(engine).filter((file) => /\.(cjs|py)$/.test(file))]
    .filter((file) => file !== 'scratch-files.cjs');
  const named = new Set();
  for (const file of sources) {
    const text = readFileSync(join(engine, file), 'utf8');
    for (const [, name] of text.matchAll(/\.codex-ci\/([A-Za-z0-9._-]+)/g)) named.add(name);
    assert.doesNotMatch(text, /focused-worker-\$\{/, `${file} builds a worker file name itself`);
  }
  assert.ok(named.size >= 15, [...named].join(' '));
  assert.deepEqual([...named].filter((name) => !isEngineFile(name)), []);
});

// Where file times have only whole seconds, a same-size edit can keep them, so no such checkout is ever removed.
test('a checkout on a filesystem with whole-second times is never proved unchanged', (t) => {
  const { snapshot, verify } = require('../engine/run-worktree.cjs');
  const root = mkdtempSync(join(tmpdir(), 'open-review-coarse-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  git(root, 'init', '-q');
  writeFileSync(join(root, 'source.txt'), 'base\n');
  git(root, 'add', 'source.txt');
  git(root, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-q', '-m', 'base');
  const worktree = join(root, 'worktree');
  git(root, '-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '-q', '--detach', worktree, 'HEAD');
  const folder = git(worktree, 'rev-parse', '--absolute-git-dir');
  assert.equal(verify(worktree, folder, snapshot(worktree, folder)), null);
  for (const file of ['source.txt', '.git']) require('node:fs').utimesSync(join(worktree, file), 1_700_000_000, 1_700_000_000);
  const coarse = snapshot(worktree, folder);
  assert.equal(coarse.uncertain, 'its filesystem keeps only whole-second times');
  assert.equal(verify(worktree, folder, coarse), 'its filesystem keeps only whole-second times');
});

// The cleanup runs in the EXIT trap under `set -e`: neither an auth cleanup that fails nor a warning it can't
// write, to a closed descriptor or to a pipe nobody reads, may replace the run's exit status or skip the
// worktree cleanup.
test('local run worktree cleanup keeps the exit status when auth cleanup or a warning fails', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'open-review-trap-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  git(root, 'init', '-q');
  git(root, 'config', 'user.name', 'Test');
  git(root, 'config', 'user.email', 'test@example.test');
  writeFileSync(join(root, 'source.txt'), 'base\n');
  git(root, 'add', 'source.txt');
  git(root, 'commit', '-q', '-m', 'base');
  const head = git(root, 'rev-parse', 'HEAD');
  const script = readFileSync(resolve(__dirname, '../engine/run-local.sh'), 'utf8');
  const start = script.indexOf('WORKTREE_GIT_DIR=""\ncreate_own_run_worktree() {');
  assert.ok(start >= 0);
  const cleanup = script.slice(start, script.indexOf('\n}\n', script.indexOf('remove_own_run_worktree() {', start)) + 3);
  const trap = script.match(/^trap "[^"]*remove_own_run_worktree[^"]*" EXIT$/m)?.[0];
  assert.ok(trap);
  for (const status of [0, 78, 124]) {
    for (const stderr of ['closed', 'unread']) {
      for (const dirty of [true, false]) {
        const runDir = join(root, `run-${status}-${stderr}-${dirty}`);
        mkdirSync(runDir);
        const source = `ROOT="$1"; RUN_DIR="$2"; HEAD_SHA="$3"; PREPARE_ONLY=false; ENGINE_DIR='${resolve(__dirname, '../engine')}'
WORKTREE="$RUN_DIR/worktree"; SETUP_LOG="$RUN_DIR/setup.log"
cleanup_auth_copy() { echo "warning: could not remove the auth copy" >&2; return 1; }
${cleanup}
create_own_run_worktree
${dirty ? 'echo kept > "$WORKTREE/notes.txt"' : ''}
${trap}
${stderr === 'closed' ? 'exec 2>&-' : ''}
exit ${status}`;
        const child = spawn('bash', ['-euo', 'pipefail', '-c', source, 'bash', root, runDir, head], { stdio: ['ignore', 'pipe', 'pipe'] });
        // Nobody reads the pipe: a write to it fails, and would end the shell with SIGPIPE.
        if (stderr === 'unread') child.stderr.destroy();
        else child.stderr.resume();
        child.stdout.resume();
        const [code, signal] = await once(child, 'close');
        assert.deepEqual({ code, signal }, { code: status, signal: null }, runDir);
        assert.equal(existsSync(join(runDir, 'worktree')), dirty, runDir);
        assert.equal(existsSync(join(runDir, 'worktree', 'notes.txt')), dirty, runDir);
      }
    }
  }
});

// Git reuses a removed worktree's folder for a worktree added later at the same path, at the same commit, with
// a fresh reflog: only the run's token there tells the run's own worktree from the replacement.
test('local run worktree cleanup keeps a worktree recreated at the run\'s path', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'open-review-recreated-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  git(root, 'init', '-q');
  writeFileSync(join(root, 'source.txt'), 'base\n');
  git(root, 'add', 'source.txt');
  git(root, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-q', '-m', 'base');
  const head = git(root, 'rev-parse', 'HEAD');
  const script = readFileSync(resolve(__dirname, '../engine/run-local.sh'), 'utf8');
  const start = script.indexOf('WORKTREE_GIT_DIR=""\ncreate_own_run_worktree() {');
  assert.ok(start >= 0);
  const cleanup = script.slice(start, script.indexOf('\n}\n', script.indexOf('remove_own_run_worktree() {', start)) + 3);
  const runDir = join(root, 'run');
  mkdirSync(runDir);
  const source = `ROOT="$1"; RUN_DIR="$2"; HEAD_SHA="$3"; PREPARE_ONLY=false; ENGINE_DIR='${resolve(__dirname, '../engine')}'
WORKTREE="$RUN_DIR/worktree"; SETUP_LOG="$RUN_DIR/setup.log"
${cleanup}
create_own_run_worktree
recorded="$WORKTREE_GIT_DIR"
git -C "$ROOT" worktree remove "$WORKTREE"
git -C "$ROOT" worktree add -q --detach "$WORKTREE" "$HEAD_SHA"
[ "$(git -C "$WORKTREE" rev-parse --absolute-git-dir)" = "$recorded" ]
remove_own_run_worktree`;
  const result = spawnSync('bash', ['-euo', 'pipefail', '-c', source, 'bash', root, runDir, head], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /kept worktree/);
  assert.ok(existsSync(join(runDir, 'worktree', 'source.txt')));
});

test('focused workers start before the parent, run beside it and are joined before posting', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'open-review-action-fw-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, '.codex-ci'));
  writeFileSync(join(root, '.codex-ci/focused-workers.json'), 'stale');
  mkdirSync(join(root, 'open-review'));
  writeFileSync(join(root, 'open-review/rules.md'), 'review rules\n');
  mkdirSync(join(root, 'bin'));
  // The fake worker stage outlives the start step, as the real one outlives it.
  writeFileSync(join(root, 'bin/node'), '#!/usr/bin/env bash\nsleep 2\nprintf "%s\\n" "$*" > "$NODE_RECORD"\n', { mode: 0o755 });
  const stepText = (name) => {
    const at = action.indexOf(`    - name: ${name}`);
    return action.slice(at, action.indexOf('    - name: ', at + 10));
  };
  const startStep = stepText('Start focused workers');
  const waitStep = stepText('Wait for focused workers');
  assert.doesNotMatch(startStep, /review_generated/);
  assert.match(startStep, /review_mode != 'skip'/);
  assert.match(startStep, /steps\.skip\.outputs\.skip != 'true'/);
  assert.match(startStep, /continue-on-error: true/);
  assert.match(startStep, /RULES_WORKER: \$\{\{ inputs\.rules-worker \}\}/);
  assert.match(startStep, /WORKER_MODEL: \$\{\{ inputs\.worker-model \}\}/);
  assert.match(startStep, /WORKER_REASONING_EFFORT: \$\{\{ inputs\.worker-reasoning-effort \}\}/);
  assert.match(action, /\n  focused-workers:\n[\s\S]*?\n    default: auto\n/);
  assert.ok(action.indexOf('    - name: Start focused workers') < action.indexOf('    - name: Run Codex'));
  assert.match(waitStep, /steps\.start-workers\.outcome == 'success'/);
  assert.match(waitStep, /review_generated == 'true'/);
  assert.match(stepText('Stop focused workers'), /if: always\(\) && steps\.start-workers\.outcome == 'success'/);
  assert.match(waitStep, /continue-on-error: true/);
  assert.ok(action.indexOf('    - name: Wait for focused workers') > action.indexOf('    - name: Verify checkout not modified'));
  assert.ok(action.indexOf('    - name: Wait for focused workers') < action.indexOf('    - name: Post results'));
  const env = {
    PATH: `${join(root, 'bin')}:${process.env.PATH}`, RUNNER_TEMP: root,
    CODEX_HOME: join(root, 'parent-home'), FOCUSED_WORKERS: 'auto', RULES_WORKER: 'true',
    DIFF_BASE_SHA: 'a'.repeat(40), NODE_RECORD: join(root, 'node-call'),
  };
  const notStarted = runShell(block('Wait for focused workers', 'run'), root, env);
  assert.notEqual(notStarted.status, 0);
  const began = Date.now();
  const started = runShell(block('Start focused workers', 'run'), root, env);
  assert.equal(started.status, 0, started.stderr);
  assert.ok(Date.now() - began < 1500, 'the start step returns while the workers run');
  assert.equal(existsSync(join(root, 'node-call')), false);
  const joined = runShell(block('Wait for focused workers', 'run'), root, env);
  assert.equal(joined.status, 0, joined.stderr);
  assert.equal(existsSync(join(root, '.codex-ci/focused-workers.json')), false);
  assert.equal(readFileSync(join(root, '.codex-ci/rules.md'), 'utf8'), 'review rules\n');
  const call = readFileSync(join(root, 'node-call'), 'utf8');
  assert.match(call, /focused-workers\.cjs run auto a{40}/);
  assert.match(call, /\/tmp\/open-review-fw\.[A-Za-z0-9]+ - \.codex-ci /);
  const privateHomeRoot = call.match(/\/tmp\/open-review-fw\.[A-Za-z0-9]+/)?.[0];
  assert.ok(privateHomeRoot, 'worker home root must be outside the runner temp directory');
  assert.equal(existsSync(privateHomeRoot), false, 'the worker stage removes its private home root');
  rmSync(join(root, 'node-call'));
  // A failed driver still reports its status, so the join does not wait for the bound.
  for (const name of ['exit', 'started', 'pid', 'log']) rmSync(join(root, `open-review/focused-workers.${name}`), { force: true });
  writeFileSync(join(root, 'bin/node'), '#!/usr/bin/env bash\nexit 3\n', { mode: 0o755 });
  assert.equal(runShell(block('Start focused workers', 'run'), root, env).status, 0);
  const failedAt = Date.now();
  assert.equal(runShell(block('Wait for focused workers', 'run'), root, env).status, 3);
  assert.ok(Date.now() - failedAt < 5000, 'a failed driver is joined promptly');
  // An unjoined review stops the workers through the driver's SIGTERM handling.
  for (const name of ['exit', 'started', 'pid', 'log']) rmSync(join(root, `open-review/focused-workers.${name}`), { force: true });
  writeFileSync(join(root, 'bin/node'),
    '#!/usr/bin/env bash\ntrap \'kill "$child"; wait "$child"; echo stopped > "$NODE_RECORD.term"; exit 143\' TERM\nsleep 30 & child=$!\ntouch "$NODE_RECORD.ready"\nwait "$child"\n', { mode: 0o755 });
  assert.equal(runShell(block('Start focused workers', 'run'), root, env).status, 0);
  const stopAt = Date.now();
  while (!existsSync(join(root, 'node-call.ready')) && Date.now() - stopAt < 3000) {}
  assert.equal(runShell(block('Stop focused workers', 'run'), root, env).status, 0);
  assert.ok(Date.now() - stopAt < 10000, 'stopping does not wait for the worker stage');
  assert.equal(readFileSync(join(root, 'node-call.term'), 'utf8'), 'stopped\n');
  assert.equal(readFileSync(join(root, 'open-review/focused-workers.exit'), 'utf8'), '143\n');
  writeFileSync(join(root, 'bin/node'), '#!/usr/bin/env bash\nsleep 2\nprintf "%s\\n" "$*" > "$NODE_RECORD"\n', { mode: 0o755 });
  for (const invalidEnv of [{ FOCUSED_WORKERS: '5' }, { RULES_WORKER: 'yes' }]) {
    const invalid = runShell(block('Start focused workers', 'run'), root, { ...env, ...invalidEnv });
    assert.notEqual(invalid.status, 0);
    assert.equal(existsSync(join(root, 'node-call')), false);
  }
});

test('the hosted action writes no credential file and removes the Codex home', (t) => {
  assert.doesNotMatch(action, /codex-auth-json-b64|auth\.json"|> "\$CODEX_HOME/);
  const root = mkdtempSync(join(tmpdir(), 'open-review-action-home-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'parent/sessions'), { recursive: true });
  const result = runShell(block('Remove Codex home', 'run'), root, { RUNNER_TEMP: root, CODEX_HOME: join(root, 'parent') });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(join(root, 'parent')), false);
});

test('the provider check fails without a provider URL', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'open-review-action-provider-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const result = runShell(block('Verify model provider reachability', 'run'), root,
    { PROVIDER_BASE_URL: '', PROVIDER_ENV_KEY: '', CODEX_CLI_VERSION: '0.157.1' });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /provider-base-url is required/);
});

// Decision gpt-6-3-astra-floor-high: the probe's /models response is the parent's model catalog.
test('the provider probe keeps a catalog that lists the parent, refuses one that does not, and drops a non-catalog', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'open-review-action-catalog-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'bin'));
  mkdirSync(join(root, 'open-review'));
  symlinkSync(resolve(__dirname, '../engine'), join(root, 'open-review/engine'));
  writeFileSync(join(root, 'bin/curl'), '#!/bin/sh\nprintf "%s" "$FAKE_MODELS"\n', { mode: 0o755 });
  const catalogFile = join(root, 'open-review/model-catalog.json');
  const probe = (body, parent = 'model-a') => runShell(block('Verify model provider reachability', 'run'), root, {
    PATH: `${join(root, 'bin')}:${process.env.PATH}`, RUNNER_TEMP: root, FAKE_MODELS: body,
    PROVIDER_BASE_URL: 'https://provider.example.test/v1', PROVIDER_ENV_KEY: '', CODEX_CLI_VERSION: '0.169.1',
    PARENT_MODEL: parent, CHILD_MODEL: 'model-b' });
  const catalog = JSON.stringify({ models: [{ slug: 'model-a' }, { slug: 'model-b' }] });

  const kept = probe(catalog);
  assert.equal(kept.status, 0, kept.stderr);
  assert.match(kept.stdout, /^Model catalog: sha256 [0-9a-f]{64}$/m);
  assert.equal(readFileSync(catalogFile, 'utf8'), catalog);

  const missing = probe(catalog, 'model-c');
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /does not list the parent model model-c/);

  const empty = probe('{"models":[]}');
  assert.equal(empty.status, 1);
  assert.match(empty.stderr, /does not list the parent model model-a/);

  const notCatalog = probe('{"data":[]}');
  assert.equal(notCatalog.status, 0, notCatalog.stderr);
  assert.match(notCatalog.stderr, /not a model catalog/);
  assert.equal(existsSync(catalogFile), false);

  // Every parent attempt, retry and resume gets the kept catalog, hosted and local.
  assert.match(block('Run Codex', 'run'), /if \[ -f "\$REVIEW_TMP\/model-catalog\.json" \]; then\n\s+PROVIDER_ARGS\+=\(-c "model_catalog_json=\\"\$REVIEW_TMP\/model-catalog\.json\\""\)/);
  assert.match(readFileSync(resolve(__dirname, '../engine/run-local.sh'), 'utf8'),
    /if \[ -n "\$MODEL_CATALOG_SHA" \]; then\n\s+PROVIDER_ARGS\+=\(-c "model_catalog_json=\\"\$MODEL_CATALOG\\""\)/);
});

test('every action the composite action calls is pinned to a full commit SHA', () => {
  const uses = [...action.matchAll(/^\s*uses:\s*(\S+)(.*)$/gm)];
  assert.ok(uses.length > 0);
  for (const [, ref, comment] of uses) {
    assert.match(ref, /^[\w.-]+\/[\w.-]+(?:\/[\w./-]+)?@[0-9a-f]{40}$/, ref);
    assert.match(comment, /^ # v\d+\.\d+\.\d+$/, `${ref} needs its version comment`);
  }
});
