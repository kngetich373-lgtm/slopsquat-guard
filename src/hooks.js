/**
 * Pre-commit hook installer.
 *
 * Copies hooks/pre-commit into the current repo's .git/hooks/pre-commit
 * and makes it executable, with a clear status message and a prompt
 * before overwriting an existing hook.
 */

import { copyFile, chmod, access } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Locate the hooks/pre-commit source file shipped with the package.
 * Resolves relative to this file: <pkg-root>/hooks/pre-commit.
 */
export function resolveHookSourcePath() {
  return path.resolve(__dirname, '..', 'hooks', 'pre-commit');
}

/**
 * Locate the .git/hooks directory for the current repository.
 * Returns null when not inside a git repository.
 */
export async function resolveGitHooksDir(cwd = process.cwd()) {
  let dir = path.resolve(cwd);
  // Walk up looking for a .git directory (file or directory).
  for (;;) {
    const gitPath = path.join(dir, '.git');
    try {
      await access(gitPath);
      return path.join(dir, '.git', 'hooks');
    } catch {
      // not found here — move up
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * Install the pre-commit hook into the current repository.
 *
 * Options:
 *   cwd       - repo to install into (default process.cwd())
 *   stdin     - readline input stream (injectable for tests)
 *   stdout    - status output stream
 *   force     - overwrite an existing hook without prompting
 *
 * Returns:
 *   { installed, skipped, message }
 * where installed=true means the hook file is now in place.
 */
export async function installHook({
  cwd = process.cwd(),
  force = false,
  stdin = process.stdin,
  stdout = process.stdout,
  hookSourcePath = resolveHookSourcePath(),
  hooksDir = null,
} = {}) {
  const write = (text) => stdout.write(text);

  if (!hooksDir) {
    hooksDir = await resolveGitHooksDir(cwd);
  }
  if (!hooksDir) {
    return {
      installed: false,
      skipped: true,
      message: 'Not inside a git repository — no hook installed. Run `git init` first, then retry.',
    };
  }

  const destination = path.join(hooksDir, 'pre-commit');

  let exists = false;
  try {
    await access(destination);
    exists = true;
  } catch {
    exists = false;
  }

  if (exists && !force) {
    let answer = false;
    if (stdin) {
      const rl = createInterface({ input: stdin, output: stdout });
      answer = await new Promise((resolve) => {
        rl.question(
          `slopsquat-guard: pre-commit hook already exists at ${destination}. Overwrite? [y/N] `,
          (line) => resolve(line.trim().toLowerCase() === 'y' || line.trim().toLowerCase() === 'yes')
        );
      });
      rl.close();
    }
    if (!answer) {
      return {
        installed: false,
        skipped: true,
        message: `Existing pre-commit hook left untouched at ${destination}.`,
      };
    }
  }

  await copyFile(hookSourcePath, destination);
  await chmod(destination, 0o755);

  write(`slopsquat-guard: installed pre-commit hook at ${destination}\n`);
  write('slopsquat-guard: the hook scans the staged package.json on every commit and blocks on CRITICAL results.\n');

  return {
    installed: true,
    skipped: false,
    message: `Installed pre-commit hook at ${destination}`,
  };
}