'use strict';

// Decides whether a local run's worktree is exactly as the run created it. `snapshot` records it right after
// `git worktree add`; `verify` compares at exit. Anything uncertain keeps the worktree. Nothing here runs a Git hook
// or filter: Git is asked only to read its index and attributes, and for status only once no filter applies.
//
// - `uncertain` at creation keeps it for good: a `.codex-ci` already there, anything Git didn't check out, a
//   checkout that differs from the reviewed commit, a filter on any file (filters run code on every check), or a
//   filesystem with whole-second times, where a same-size edit can keep its times.
// - The worktree's own folder, by device and inode, never a link: a worktree moved, replaced or linked differs.
// - Every entry under it, by its name in bytes, its type, mode, device and inode, and for anything but a directory
//   its size and its modification and change times, leaving out the engine's own `.codex-ci`.
// - Git's index for it, entry by entry, so a change only staged differs.
// - Every file in Git's folder for it but the index, by name and contents: HEAD, its reflog, ORIG_HEAD, refs.
// - At `verify`, `.codex-ci` holds only regular files named in scratch-files.cjs.
//
//   node run-worktree.cjs snapshot <worktree> <git-folder>             (JSON on stdout)
//   node run-worktree.cjs verify <worktree> <git-folder> <snapshot>    (exit 0 when unchanged, 1 when not)

const crypto = require('node:crypto');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const { isEngineFile } = require('./scratch-files.cjs');

const SCRATCH = '.codex-ci';

function git(root, args, input) {
  return execFileSync('git', ['--no-optional-locks', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
    '-c', 'core.untrackedCache=false', '-C', root, ...args], { input, maxBuffer: 1 << 30 });
}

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

function isScratch(name) {
  const text = name.toString('latin1');
  return text === SCRATCH || text.startsWith(`${SCRATCH}/`);
}

function worktreeDigest(root) {
  const hash = crypto.createHash('sha256');
  let subSecond = false;
  for (const [name, stat] of entries(root)) {
    if (isScratch(name)) continue;
    const identity = [stat.mode, stat.dev, stat.ino];
    if (!stat.isDirectory()) {
      identity.push(stat.size, stat.mtimeNs, stat.ctimeNs);
      subSecond ||= stat.mtimeNs % 1_000_000_000n !== 0n;
    }
    hash.update(name).update('\0').update(identity.join(':')).update('\n');
  }
  return { digest: hash.digest('hex'), subSecond };
}

function rootIdentity(root) {
  const stat = fs.lstatSync(root, { bigint: true });
  return stat.isDirectory() ? `${stat.dev}:${stat.ino}` : null;
}

function indexDigest(root) {
  return crypto.createHash('sha256').update(git(root, ['ls-files', '--stage', '-z'])).digest('hex');
}

// HEAD's one creation entry as `git worktree add` writes it: no old object, the new one, identity, time and zone,
// then the end of the line, with no tab and no message.
const CREATION_ENTRY = /^(?:0{40}|0{64}) [0-9a-f]{40}(?:[0-9a-f]{24})? [^\t\n]* \d+ [+-]\d{4}\t?\n$/;

// Git's reflog expiry (`git gc`, `git maintenance`, which a fetch in any checkout of the repository can start)
// writes every worktree's reflogs back, and writes a tab before that entry's empty message. That one tab, on that
// one entry, is let go; every other byte of every file still has to match. Expiry can also drop the entries of a
// HEAD that moved and came back, so HEAD's own file is held to its inode and times: any update rewrites it, and
// expiry never does.
function creationEntry(bytes) {
  const text = bytes.toString('latin1');
  return CREATION_ENTRY.test(text) && text.endsWith('\t\n') ? Buffer.from(`${text.slice(0, -2)}\n`, 'latin1') : bytes;
}

function gitFolderDigest(folder) {
  const hash = crypto.createHash('sha256');
  for (const [name, stat] of entries(folder)) {
    const text = name.toString('latin1');
    if (text === 'index') continue;
    hash.update(name).update('\0');
    if (!stat.isFile()) hash.update(`type:${stat.mode}`);
    else {
      const bytes = fs.readFileSync(Buffer.concat([Buffer.from(`${folder}/`), name]));
      hash.update(text === 'logs/HEAD' ? creationEntry(bytes) : bytes);
      if (text === 'HEAD') hash.update(`\0${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}`);
    }
    hash.update('\n');
  }
  return hash.digest('hex');
}

/** Why this checkout can never be proved unchanged, or null. */
function uncertainty(root, subSecond) {
  const tracked = git(root, ['ls-files', '-z']).toString('latin1').split('\0').filter(Boolean);
  const files = new Set(tracked);
  const folders = new Set();
  for (const file of tracked) {
    for (let at = file.indexOf('/'); at !== -1; at = file.indexOf('/', at + 1)) folders.add(file.slice(0, at));
  }
  for (const [name, stat] of entries(root)) {
    const text = name.toString('latin1');
    if (isScratch(name)) return `a ${SCRATCH} was there before the run`;
    if (text !== '.git' && !(files.has(text) || (stat.isDirectory() && folders.has(text)))) return 'checking out left files Git did not check out';
  }
  const attributes = git(root, ['check-attr', '-z', '--stdin', 'filter'], tracked.join('\0')).toString('latin1').split('\0');
  for (let at = 2; at < attributes.length; at += 3) {
    if (attributes[at] !== 'unspecified' && attributes[at] !== 'unset') return 'a Git filter applies to its files';
  }
  if (git(root, ['status', '--porcelain', '-z', '--ignored=matching', '--untracked-files=all']).length > 0) {
    return 'the checkout differs from the reviewed commit';
  }
  if (tracked.length > 0 && !subSecond) return 'its filesystem keeps only whole-second times';
  return null;
}

function snapshot(root, folder) {
  const worktree = worktreeDigest(root);
  return {
    root: rootIdentity(root),
    worktree: worktree.digest,
    index: indexDigest(root),
    gitFolder: gitFolderDigest(folder),
    uncertain: uncertainty(root, worktree.subSecond),
  };
}

/** True when `.codex-ci` is absent, or a folder holding only regular files the engine writes. */
function scratchIsEngineOwn(root) {
  const scratch = `${root}/${SCRATCH}`;
  let stat;
  try { stat = fs.lstatSync(scratch); } catch (error) { if (error.code === 'ENOENT') return true; throw error; }
  if (!stat.isDirectory()) return false;
  return fs.readdirSync(scratch, { withFileTypes: true }).every(entry => entry.isFile() && isEngineFile(entry.name));
}

function verify(root, folder, recorded) {
  if (recorded.uncertain !== null) return recorded.uncertain;
  if (recorded.root === null || rootIdentity(root) !== recorded.root) return 'its folder was moved, replaced or linked';
  if (!scratchIsEngineOwn(root)) return `its ${SCRATCH} holds something the engine does not write`;
  if (worktreeDigest(root).digest !== recorded.worktree) return 'its files changed';
  if (indexDigest(root) !== recorded.index) return 'its index changed';
  if (gitFolderDigest(folder) !== recorded.gitFolder) return 'its Git folder changed';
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
