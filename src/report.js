/**
 * Output formatting for scan results.
 *
 * - printHumanReport: colored terminal output using raw ANSI escape codes
 *   (no chalk dependency).
 * - printJsonReport: JSON output for CI and downstream tooling.
 */

import { SEVERITY } from './scanner.js';

const ANSI = {
  reset: '\u001b[0m',
  red: '\u001b[31m',
  yellow: '\u001b[33m',
  green: '\u001b[32m',
  bold: '\u001b[1m',
  dim: '\u001b[2m',
};

/**
 * Count results by severity.
 */
export function summarizeResults(results) {
  const summary = { total: results.length, critical: 0, warning: 0, ok: 0 };
  for (const result of results) {
    if (result.severity === SEVERITY.CRITICAL) summary.critical += 1;
    else if (result.severity === SEVERITY.WARNING) summary.warning += 1;
    else summary.ok += 1;
  }
  return summary;
}

function colorForSeverity(severity) {
  switch (severity) {
    case SEVERITY.CRITICAL:
      return ANSI.red;
    case SEVERITY.WARNING:
      return ANSI.yellow;
    default:
      return ANSI.green;
  }
}

/**
 * Print a human-readable, colored report to `stream` (defaults to
 * stdout). Shows CRITICAL results in red, WARNING in yellow, each reason
 * indented underneath, plus a summary line. If anything is CRITICAL, a
 * clear "install blocked" message is printed.
 */
export function printHumanReport(results, { stream = process.stdout, ecosystem = 'npm' } = {}) {
  const registryName = ecosystem === 'pip' ? 'PyPI' : 'npm';
  const summary = summarizeResults(results);

  if (results.length === 0) {
    stream.write('No dependencies found to scan.\n');
    return summary;
  }

  stream.write(`${ANSI.bold}slopsquat-guard scan results:${ANSI.reset}\n\n`);

  for (const result of results) {
    const color = colorForSeverity(result.severity);
    stream.write(`${color}${result.severity}${ANSI.reset}  ${ANSI.bold}${result.name}${ANSI.reset}\n`);
    for (const reason of result.reasons) {
      stream.write(`    ${ANSI.dim}•${ANSI.reset} ${reason}\n`);
    }
    stream.write('\n');
  }

  stream.write(
    `${ANSI.bold}Summary:${ANSI.reset} ${summary.total} total, ${ANSI.red}${summary.critical} critical${ANSI.reset}, ` +
    `${ANSI.yellow}${summary.warning} warning${ANSI.reset}, ${ANSI.green}${summary.ok} ok${ANSI.reset}\n`
  );

  if (summary.critical > 0) {
    stream.write(
      `${ANSI.red}${ANSI.bold}Install blocked: ${summary.critical} package(s) could not be verified ` +
      `against the ${registryName} registry. Do not install until you confirm the package names.${ANSI.reset}\n`
    );
  }

  return summary;
}

/**
 * Print a JSON report with the per-result details plus a summary object
 * (total / critical / warning / ok counts).
 */
export function printJsonReport(results, { stream = process.stdout } = {}) {
  const summary = summarizeResults(results);
  const payload = {
    summary,
    results,
  };
  stream.write(`${JSON.stringify(payload, null, 2)}\n`);
  return summary;
}

export { ANSI };