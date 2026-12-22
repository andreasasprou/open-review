'use strict';

// Proves a local run's worktree is exactly as the run created it, from the filesystem alone, so the proof runs
// no Git hook or filter. `snapshot` records it right after `git worktree add`; `verify` compares at exit.
//
// - Every entry under the worktree, by its name in bytes, its type, mode, device and inode, and for anything but
//   a directory its size and its modification and change times, leaving out the engine's own `.codex-ci`. A new,
//   removed, edited, touched or copied entry differs, and so does a worktree replaced or recreated at its path:
//   no copy keeps a change time, and the inode tells a copy apart where times have only whole seconds.
// - The names in Git's folder for the worktree, where a reset leaves ORIG_HEAD and worktree-private refs live.
// - `foreign`: the worktree held something Git didn't check out (a filter's or a checkout's side effect, or a
//   `.codex-ci` already there). Such a worktree is always kept.
//
//   node run-worktree.cjs snapshot <worktree> <git-folder>             (JSON on stdout)
//   node run-worktree.cjs verify <worktree> <git-folder> <snapshot>    (exit 0 when unchanged, 1 when not)

const crypto = require('node:crypto');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');

const SCRATCH = '.codex-ci';

/** Every entry below `root`, depth first, as [relative name in bytes, lstat]; links are never followed. */
function entries(root) {
  const found = [];
  const pending = [Buffer.alloc(0)];
  while (pending.length > 0) {
    const relative = pending.pop();
    const directory = relative.length === 0 ? Buffer.from(root) : Buffer.concat([Buffer.from(`${root}/`), relative]);
    for (const name of fs.readdirSync(directory, { encoding: 'buffer' })) {
      const child = relative.length === 0 ? name : Buffer.concat([relative, Buffer.from('/'), name]);
      const stat = fs.lstatSync(Buffer.concat([Buffer.from(`${root}/`), child]), { bigint: true });
      found.push([child, stat]);
      if (stat.isDirectory()) pending.push(child);
    }
  }
  return found.sort(([a], [b]) => Buffer.compare(a, b));
}

function describe(stat) {
  const identity = [stat.mode, stat.dev, stat.ino];
  return (stat.isDirectory() ? identity : [...identity, stat.size, stat.mtimeNs, stat.ctimeNs]).join(':');
}

function worktreeDigest(root) {
  const hash = crypto.createHash('sha256');
  for (const [name, stat] of entries(root)) {
    const text = name.toString('latin1');
    if (text === SCRATCH || text.startsWith(`${SCRATCH}/`)) continue;
    hash.update(name).update('\0').update(describe(stat)).update('\n');
  }
  return hash.digest('hex');
}

function gitFolderNames(folder) {
  return entries(folder).map(([name]) => name.toString('latin1'));
}

/** True when the worktree holds anything besides `.git` that isn't a tracked path or a folder holding one. */
function holdsForeign(root) {
  const tracked = execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-C', root, 'ls-files', '-z'],
    { maxBuffer: 1 << 30 }).toString('latin1').split('\0').filter(Boolean);
  const files = new Set(tracked);
  const folders = new Set();
  for (const file of tracked) {
    for (let at = file.indexOf('/'); at !== -1; at = file.indexOf('/', at + 1)) folders.add(file.slice(0, at));
  }
  return entries(root).some(([name, stat]) => {
    const text = name.toString('latin1');
    if (text === '.git') return false;
    return !(files.has(text) || (stat.isDirectory() && folders.has(text)));
  });
}

function snapshot(root, folder) {
  return {
    worktree: worktreeDigest(root),
    gitFolder: gitFolderNames(folder),
    foreign: holdsForeign(root),
  };
}

function verify(root, folder, recorded) {
  if (recorded.foreign) return 'it held files Git did not check out when the run created it';
  if (worktreeDigest(root) !== recorded.worktree) return 'its files changed';
  if (JSON.stringify(gitFolderNames(folder)) !== JSON.stringify(recorded.gitFolder)) return 'its Git folder changed';
  return null;
}

function main([command, root, folder, recorded]) {
  if (command === 'snapshot' && root && folder) {
    process.stdout.write(`${JSON.stringify(snapshot(root, folder))}\n`);
    return 0;
  }
  if (command === 'verify' && root && folder && recorded) {
    const reason = verify(root, folder, JSON.parse(fs.readFileSync(recorded, 'utf8')));
    if (reason === null) return 0;
    process.stderr.write(`run worktree kept: ${reason}\n`);
    return 1;
  }
  process.stderr.write('usage: run-worktree.cjs snapshot <worktree> <git-folder> | verify <worktree> <git-folder> <snapshot>\n');
  return 2;
}

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`run worktree kept: ${error.message}\n`);
    process.exitCode = 2;
  }
}

module.exports = { snapshot, verify };
