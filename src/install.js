/**
 * Install wrapper ("stop it before it runs" layer).
 *
 * `guardInstall` parses package names out of `npm install` / `pnpm add` /
 * `yarn add` style arguments, evaluates each one BEFORE the real install
 * runs, and blocks on any CRITICAL result unless `--force` was given.
 */

import { spawn } from 'node:child_process';
import { evaluatePackage, SEVERITY } from './scanner.js';

const MANAGER_COMMANDS = {
  npm: 'npm',
  pnpm: 'pnpm',
  yarn: 'yarn',
};

/**
 * Flags consumed by slopsquat-guard itself and never forwarded to the
 * real package manager:
 *  - `--force` / `-f` — the conscious override for a CRITICAL block.
 *  - `--fast`         — skips the expensive mashup-name heuristic
 *                       (mirrors `scan --fast`).
 */
const GUARD_FLAGS = new Set(['--force', '-f', '--fast']);

/**
 * Subcommand verbs that are dropped rather than treated as package names.
 * runInstall prepends the correct subcommand per package manager, so
 * forwarding an explicit `install`/`add` would produce a doubled verb.
 */
const VERBS = new Set(['install', 'add']);

/**
 * Options that take a value. The following token would otherwise look like
 * a package name (e.g. `--registry https://...`), so its value is forwarded
 * and skipped during package-name extraction.
 */
const VALUE_OPTIONS = new Set([
  '--prefix', '--registry', '--tag', '--network-concurrency',
  '--child-concurrency', '--link', '--platform', '--arch',
]);

/**
 * Map each package manager to its install subcommand.
 */
function installCommandFor(manager) {
  if (manager === 'npm') return ['install'];
  if (manager === 'pnpm') return ['add'];
  if (manager === 'yarn') return ['add'];
  throw new Error(`Unsupported package manager "${manager}" (supported: npm, pnpm, yarn)`);
}

/**
 * Extract the bare package name from an npm-style spec.
 *
 *   "left-pad"           -> "left-pad"
 *   "left-pad@^1.0.0"    -> "left-pad"
 *   "@scope/pkg"         -> "@scope/pkg"
 *   "@scope/pkg@1.2.3"   -> "@scope/pkg"
 *   "react@latest"       -> "react"
 */
function extractPackageName(token) {
  if (token.startsWith('@')) {
    const at = token.lastIndexOf('@');
    return at > 0 ? token.slice(0, at) : token;
  }
  const at = token.indexOf('@');
  return at > 0 ? token.slice(0, at) : token;
}

/**
 * Extract package names from install-style arguments.
 *
 * Rules:
 *  - `--force` / `-f` (the conscious override) and `--fast` (skip the
 *    mashup heuristic) are consumed by the guard — never forwarded, never
 *    treated as package names.
 *  - Subcommand verbs (`install`, `add`) are dropped — runInstall prepends
 *    the right subcommand for the package manager.
 *  - Any other flag is forwarded untouched; options known to take a value
 *    consume the following token so that value isn't mistaken for a name.
 *  - Any remaining non-flag token is a package spec: the original token is
 *    forwarded to the real installer (preserving any version range), and
 *    the bare name is extracted for evaluation.
 *
 * Returns { packageNames, forwardArgs }.
 */
export function parseInstallArgs(args) {
  const packageNames = [];
  const forwardArgs = [];
  let skipNextValue = false;

  for (const arg of args) {
    if (skipNextValue) {
      forwardArgs.push(arg);
      skipNextValue = false;
      continue;
    }

    if (GUARD_FLAGS.has(arg)) {
      continue; // consumed by slopsquat-guard
    }

    if (!arg.startsWith('-')) {
      if (VERBS.has(arg)) {
        continue; // dropped — runInstall prepends the subcommand
      }
      forwardArgs.push(arg);
      packageNames.push(extractPackageName(arg));
      continue;
    }

    forwardArgs.push(arg);
    if (VALUE_OPTIONS.has(arg)) {
      skipNextValue = true;
    }
  }

  return { packageNames, forwardArgs };
}

/**
 * Run the real install command, inheriting stdio so the user sees the
 * package manager's own output. Resolves with the child's exit code, or
 * { error } if spawning itself failed.
 */
function runInstall({ manager, forwardArgs, cwd, env, stdio = 'inherit', spawnFn = spawn }) {
  return new Promise((resolve) => {
    const cmd = MANAGER_COMMANDS[manager];
    const args = [...installCommandFor(manager), ...forwardArgs];
    const child = spawnFn(cmd, args, { cwd, env, stdio, shell: false });
    child.on('error', (error) => resolve({ error }));
    child.on('close', (code) => resolve({ code }));
  });
}

/**
 * Guard an install before it runs.
 *
 *  1. Parse package names out of the install arguments.
 *  2. Evaluate each name via evaluatePackage (the deterministic
 *     existence gate + heuristics) BEFORE touching the real installer.
 *  3. If any name is CRITICAL and `--force` was not passed, abort with a
 *     clear message. WARNINGs are reported but never block an install.
 *  4. Otherwise spawn the real `npm install` / `pnpm add` / `yarn add`
 *     with the remaining arguments.
 *
 * Options:
 *   force, skipMashupCheck, cwd, env, log, run (injectable for tests)
 *
 * Returns { blocked, results, code, error, manager }.
 */
export async function guardInstall(packageManager, args, options = {}) {
  const {
    force = false,
    skipMashupCheck = false,
    cwd = process.cwd(),
    env = process.env,
    log = console.log,
    run = runInstall,
  } = options;

  const manager = (packageManager || 'npm').toLowerCase();
  if (!(manager in MANAGER_COMMANDS)) {
    throw new Error(`Unsupported package manager "${packageManager}" (supported: npm, pnpm, yarn)`);
  }

  const { packageNames, forwardArgs } = parseInstallArgs(args);

  const results = [];
  for (const name of packageNames) {
    results.push(await evaluatePackage(name, { skipMashupCheck }));
  }

  const critical = results.filter((r) => r.severity === SEVERITY.CRITICAL);

  if (critical.length > 0 && !force) {
    for (const result of critical) {
      log(`${result.name}: ${result.reasons.join(' ')}`);
    }
    log(
      `${critical.length} package(s) failed the slopsquatting check. ` +
      `Install blocked. Re-run with --force to override consciously.`
    );
    return { blocked: true, results, code: 1, error: null, manager };
  }

  if (critical.length > 0 && force) {
    log(
      `${critical.length} package(s) failed the slopsquatting check, but --force was provided — ` +
      `proceeding with the install.`
    );
  }

  const outcome = await run({ manager, forwardArgs, cwd, env });

  return {
    blocked: false,
    results,
    code: outcome?.code ?? 0,
    error: outcome?.error ?? null,
    manager,
  };
}

export { MANAGER_COMMANDS, runInstall };
