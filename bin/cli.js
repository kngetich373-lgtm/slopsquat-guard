#!/usr/bin/env node
/**
 * slopsquat-guard CLI entry point.
 *
 * Subcommands:
 *   scan [file]       — scan a package.json / requirements.txt /
 *                       pyproject.toml for slopsquatted dependencies
 *                       (file type auto-detected)
 *   check <name>      — evaluate a single package name (the shape an AI
 *                       coding agent would call before `npm install <name>`
 *                       or `pip install <name>`)
 *   install <manager> — wrap npm/pnpm/yarn installs, blocking on CRITICAL
 *                       results before the real installer runs
 *   init-hooks        — install the pre-commit hook into the current repo
 */

import { Command } from 'commander';
import path from 'node:path';
import {
  scanManifestFile,
  scanPackageJsonFile,
  evaluatePackage,
  detectEcosystem,
  ECOSYSTEMS,
  SEVERITY,
} from '../src/scanner.js';
import { guardInstall } from '../src/install.js';
import { installHook } from '../src/hooks.js';
import { printHumanReport, printJsonReport } from '../src/report.js';

const program = new Command();

program
  .name('slopsquat-guard')
  .description(
    'Defend against slopsquatting — malicious npm and PyPI packages registered under names AI coding agents commonly hallucinate.'
  )
  .version('0.1.0')
  // Required by the `install` subcommand's passThroughOptions: options
  // after positional arguments stay unparsed and flow into the variadic
  // args, so e.g. `--dry-run` reaches the real package manager.
  .enablePositionalOptions();

// ---------------------------------------------------------------------------
// scan [file=package.json]
// ---------------------------------------------------------------------------
program
  .command('scan')
  .description('Scan a dependency manifest (package.json, requirements.txt, or pyproject.toml) for slopsquatted dependency names (defaults to ./package.json)')
  .argument('[file]', 'Path to the manifest to scan', 'package.json')
  .option('--ecosystem <npm|pip>', 'Override ecosystem auto-detection (default: inferred from the file name)')
  .option('--json', 'Emit a JSON report instead of colored terminal output')
  .option('--fail-on-warning', 'Exit with code 1 on WARNING results too (not just CRITICAL)')
  .option('--fast', 'Skip the expensive mashup-name heuristic')
  .action(async (file, options) => {
    try {
      const resolved = path.resolve(file);

      let ecosystem = options.ecosystem;
      if (ecosystem) {
        ecosystem = ecosystem.toLowerCase();
        if (ecosystem !== ECOSYSTEMS.NPM && ecosystem !== ECOSYSTEMS.PIP) {
          throw new Error(`Invalid --ecosystem "${options.ecosystem}" (expected npm or pip)`);
        }
      } else {
        ecosystem = detectEcosystem(file);
        if (!ecosystem) {
          throw new Error(
            `Cannot detect ecosystem from "${file}" (expected package.json, requirements.txt, or pyproject.toml). ` +
            `Pass --ecosystem npm|pip explicitly.`
          );
        }
      }

      const isPip = ecosystem === ECOSYSTEMS.PIP;
      const scan = isPip
        ? scanManifestFile // auto-dispatches to requirements/pyproject
        : scanPackageJsonFile;
      const { results } = await scan(resolved, {
        skipMashupCheck: options.fast === true,
        ecosystem,
      });

      const summary = options.json
        ? printJsonReport(results)
        : printHumanReport(results, { ecosystem });

      const hasCritical = summary.critical > 0;
      const hasWarning = summary.warning > 0;
      if (hasCritical || (options.failOnWarning && hasWarning)) {
        process.exitCode = 1;
      }
    } catch (error) {
      console.error(`slopsquat-guard: ${error.message}`);
      process.exitCode = 1;
    }
  });

// ---------------------------------------------------------------------------
// check <name>
// ---------------------------------------------------------------------------
program
  .command('check')
  .description('Evaluate a single package name against the slopsquatting signals')
  .argument('<name>', 'The package name to evaluate')
  .option('--ecosystem <npm|pip>', 'Package ecosystem to check against (default: npm)')
  .option('--json', 'Emit a JSON report instead of colored terminal output')
  .action(async (name, options) => {
    try {
      let ecosystem = options.ecosystem ? options.ecosystem.toLowerCase() : ECOSYSTEMS.NPM;
      if (ecosystem !== ECOSYSTEMS.NPM && ecosystem !== ECOSYSTEMS.PIP) {
        throw new Error(`Invalid --ecosystem "${options.ecosystem}" (expected npm or pip)`);
      }
      const result = await evaluatePackage(name, { ecosystem });
      const summary = options.json
        ? printJsonReport([result])
        : printHumanReport([result], { ecosystem });

      if (summary.critical > 0) {
        process.exitCode = 1;
      }
    } catch (error) {
      console.error(`slopsquat-guard: ${error.message}`);
      process.exitCode = 1;
    }
  });

// ---------------------------------------------------------------------------
// install <package-manager> [args...]
// ---------------------------------------------------------------------------
program
  .command('install')
  .description('Wrap npm/pnpm/yarn installs and block on CRITICAL slopsquatting signals before the real install runs')
  .argument('<package-manager>', 'Which package manager to run: npm, pnpm, or yarn')
  .argument('[args...]', 'Arguments passed through to the real install command (e.g. package names, flags)')
  .option('--force', 'Proceed with the install even if a package fails the CRITICAL check (conscious override)')
  .option('--fast', 'Skip the expensive mashup-name heuristic')
  // Unknown flags (e.g. npm's own --dry-run) must flow through into the
  // variadic args untouched so the real package manager receives them.
  .allowUnknownOption()
  .passThroughOptions()
  .action(async (packageManager, args, options) => {
    try {
      const argsList = Array.isArray(args) ? args : [];
      // With .passThroughOptions() the guard's own flags end up in the
      // passthrough args; detect them there OR as parsed options.
      const force = options.force === true || argsList.includes('--force') || argsList.includes('-f');
      const fast = options.fast === true || argsList.includes('--fast');

      // Collect evaluation summary lines so we can show a WARNING report
      // for non-blocked installs without duplicating scanner logic.
      const infoLines = [];
      const outcome = await guardInstall(packageManager, argsList, {
        force,
        skipMashupCheck: fast,
        log: (line) => infoLines.push(line),
      });

      // Print any collected evaluation messages BEFORE the real install
      // output would appear (for non-blocked installs we run after the
      // fact, but that's fine — this is informational).
      for (const line of infoLines) {
        console.log(line);
      }

      if (outcome.blocked) {
        process.exitCode = outcome.code || 1;
      } else if (outcome.error) {
        console.error(`slopsquat-guard: failed to run ${outcome.manager} install: ${outcome.error.message}`);
        process.exitCode = 1;
      } else if (outcome.code !== 0) {
        // Real installer reported a failure — preserve its exit code.
        process.exitCode = outcome.code;
      }

      // For installs that proceeded, surface the evaluation results so
      // WARNINGs are actually reported (README promise) and the check is
      // visible. Skip when CRITICALs survived via --force — printHumanReport
      // would print a misleading "Install blocked" line; the override log
      // lines above already covered that case.
      if (!outcome.blocked && !outcome.error && Array.isArray(outcome.results)) {
        const hasCritical = outcome.results.some((r) => r.severity === SEVERITY.CRITICAL);
        if (!hasCritical && outcome.results.length > 0) {
          printHumanReport(outcome.results);
        }
      }
    } catch (error) {
      console.error(`slopsquat-guard: ${error.message}`);
      process.exitCode = 1;
    }
  });

// ---------------------------------------------------------------------------
// init-hooks
// ---------------------------------------------------------------------------
program
  .command('init-hooks')
  .description('Install the slopsquat-guard pre-commit hook into the current git repository')
  .option('--force', 'Overwrite an existing .git/hooks/pre-commit without prompting')
  .action(async (options) => {
    try {
      const result = await installHook({ force: options.force === true });
      console.log(result.message);
      if (!result.installed) {
        process.exitCode = 1;
      }
    } catch (error) {
      console.error(`slopsquat-guard: ${error.message}`);
      process.exitCode = 1;
    }
  });

program.parseAsync(process.argv);