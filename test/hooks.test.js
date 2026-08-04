import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, stat, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { installHook, resolveHookSourcePath } from '../src/hooks.js';

async function tempDir() {
  return mkdtemp(path.join(tmpdir(), 'slopsquat-guard-hooks-'));
}

/** Capture writes into a buffer stream stand-in. */
function captureStream() {
  let text = '';
  return {
    write: (chunk) => {
      text += chunk;
    },
    get text() {
      return text;
    },
  };
}

/**
 * A fake stdin stream for node:readline. `Readable.from` buffers the chunk
 * until readline attaches a consumer, so the prompt always sees the answer
 * regardless of readline's async initialization.
 */
function answeringStdin(answer) {
  return Readable.from([`${answer}\n`]);
}

test('installHook copies the hook file and makes it executable', async () => {
  const dir = await tempDir();
  const hooksDir = path.join(dir, '.git', 'hooks');
  await mkdir(hooksDir, { recursive: true });

  const source = path.join(dir, 'pre-commit-source');
  await writeFile(source, '#!/usr/bin/env bash\necho demo-hook\n', { mode: 0o755 });

  const stdout = captureStream();
  const result = await installHook({
    hooksDir,
    hookSourcePath: source,
    stdout,
  });

  assert.equal(result.installed, true);
  assert.equal(result.skipped, false);

  const dest = path.join(hooksDir, 'pre-commit');
  const content = await readFile(dest, 'utf8');
  assert.match(content, /demo-hook/);

  const mode = (await stat(dest)).mode;
  // Executable bits set for at least the owner (0o755 => & 0o111).
  assert.ok(mode & 0o100, 'hook must be executable by the owner');
  assert.ok(stdout.text.includes('installed pre-commit hook'), 'status message expected');
});

test('installHook prompts before overwriting and skips when the user says no', async () => {
  const dir = await tempDir();
  const hooksDir = path.join(dir, '.git', 'hooks');
  await mkdir(hooksDir, { recursive: true });

  const source = path.join(dir, 'pre-commit-source');
  await writeFile(source, 'new-hook-content\n');

  const dest = path.join(hooksDir, 'pre-commit');
  await writeFile(dest, 'existing-hook-content\n');

  const stdout = captureStream();
  const result = await installHook({
    hooksDir,
    hookSourcePath: source,
    stdin: answeringStdin('n'),
    stdout,
  });

  assert.equal(result.installed, false);
  assert.equal(result.skipped, true);
  assert.match(result.message, /left untouched/);

  // The existing hook must not be clobbered.
  const content = await readFile(dest, 'utf8');
  assert.match(content, /existing-hook-content/);
});

test('installHook overwrites an existing hook when the user says yes', async () => {
  const dir = await tempDir();
  const hooksDir = path.join(dir, '.git', 'hooks');
  await mkdir(hooksDir, { recursive: true });

  const source = path.join(dir, 'pre-commit-source');
  await writeFile(source, 'new-hook-content\n');

  const dest = path.join(hooksDir, 'pre-commit');
  await writeFile(dest, 'existing-hook-content\n');

  const result = await installHook({
    hooksDir,
    hookSourcePath: source,
    stdin: answeringStdin('y'),
    stdout: captureStream(),
  });

  assert.equal(result.installed, true);
  const content = await readFile(dest, 'utf8');
  assert.match(content, /new-hook-content/);
});

test('installHook overwrites without prompting when --force is given', async () => {
  const dir = await tempDir();
  const hooksDir = path.join(dir, '.git', 'hooks');
  await mkdir(hooksDir, { recursive: true });

  const source = path.join(dir, 'pre-commit-source');
  await writeFile(source, 'forced-hook-content\n');

  const dest = path.join(hooksDir, 'pre-commit');
  await writeFile(dest, 'existing-hook-content\n');

  const result = await installHook({
    hooksDir,
    hookSourcePath: source,
    force: true,
    stdin: null, // must not be consulted
    stdout: captureStream(),
  });

  assert.equal(result.installed, true);
  const content = await readFile(dest, 'utf8');
  assert.match(content, /forced-hook-content/);
});

test('installHook reports skipped when not inside a git repository', async () => {
  // A guaranteed repo-free directory: installHook walks up from `cwd`,
  // so an empty temp dir (parent is the OS tmpdir, not a repo) is safe.
  const dir = await tempDir();
  const result = await installHook({ cwd: dir });

  assert.equal(result.installed, false);
  assert.equal(result.skipped, true);
  assert.match(result.message, /Not inside a git repository/);
});

test('resolveHookSourcePath points at the shipped hooks/pre-commit file', async () => {
  const source = resolveHookSourcePath();
  const content = await readFile(source, 'utf8');
  assert.match(content, /slopsquat-guard pre-commit hook/);
  assert.match(content, /git diff --cached/);
});