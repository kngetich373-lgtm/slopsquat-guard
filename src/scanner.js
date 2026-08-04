/**
 * Core scanning engine: parses dependency manifests (package.json,
 * requirements.txt, pyproject.toml), evaluates individual package names
 * against the appropriate registry, and scans dependency lists with
 * bounded concurrency.
 *
 * Two ecosystems are supported:
 *   - npm  -> npm registry + npm downloads API + npm search mashup
 *   - pip  -> PyPI JSON API + pypistats mirror + bundled PyPI name list
 *
 * `ecosystem` defaults to "npm" everywhere, and the npm code paths
 * (message strings, behavior) are kept byte-for-byte identical to the
 * pre-Python implementation.
 */

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  fetchPackageMetadata as fetchNpmMetadata,
  getCreatedDate as getNpmCreatedDate,
} from './registry.js';
import {
  fetchPackageMetadata as fetchPypiMetadata,
  getCreatedDate as getPypiCreatedDate,
} from './registries/pypi.js';
import {
  isRecentlyRegistered,
  checkMashupPattern as checkNpmMashupPattern,
  getWeeklyDownloadsSignal,
  checkPythonMashupPattern,
  getPythonDownloadsSignal,
} from './heuristics.js';
import { parseRequirements } from './parsers/requirements.js';
import { parsePyproject } from './parsers/pyproject.js';

export const SEVERITY = {
  CRITICAL: 'CRITICAL',
  WARNING: 'WARNING',
  OK: 'OK',
};

export const ECOSYSTEMS = {
  NPM: 'npm',
  PIP: 'pip',
};

/**
 * Per-ecosystem registry client + phrasing.
 *
 * The npm variants of every message string must stay byte-for-byte
 * identical to the pre-Python implementation so Phase 1-3 output never
 * regresses.
 */
const REGISTRIES = {
  [ECOSYSTEMS.NPM]: {
    label: 'npm',
    fetchPackageMetadata: fetchNpmMetadata,
    getCreatedDate: getNpmCreatedDate,
    getDownloadsSignal: getWeeklyDownloadsSignal,
    checkMashupPattern: checkNpmMashupPattern,
    lookupFailedReason: (message) =>
      `Registry lookup failed (${message}) — cannot verify this package.`,
    notFoundReason: (name) =>
      `Package "${name}" does not exist on the npm registry. This is the core slopsquatting signal: an AI agent may have hallucinated this name, and an attacker may have already registered it (or could) to catch this exact install.`,
    lowDownloadsNullPhrase: 'unknown (downloads API 404 — common for brand-new packages)',
    mashupMessage: (mashupReasons) =>
      `Name looks like a mashup of popular real packages: ${mashupReasons.join('; ')}. AI agents frequently mash names together when hallucinating.`,
  },
  [ECOSYSTEMS.PIP]: {
    label: 'PyPI',
    fetchPackageMetadata: fetchPypiMetadata,
    getCreatedDate: getPypiCreatedDate,
    getDownloadsSignal: getPythonDownloadsSignal,
    checkMashupPattern: checkPythonMashupPattern,
    lookupFailedReason: (message) =>
      `PyPI lookup failed (${message}) — cannot verify this package.`,
    notFoundReason: (name) =>
      `Package "${name}" does not exist on PyPI. This is the core slopsquatting signal: an AI agent may have hallucinated this name, and an attacker may have already registered it (or could) to catch this exact install.`,
    lowDownloadsNullPhrase: 'unknown (pypistats mirror 404 — common for brand-new packages)',
    mashupMessage: (mashupReasons) =>
      `Name looks like a mashup of popular real PyPI packages: ${mashupReasons.join('; ')}. AI agents frequently mash names together when hallucinating.`,
  },
};

/** Resolve the registry client for an ecosystem, validating the name. */
function getRegistry(ecosystem) {
  const registry = REGISTRIES[ecosystem];
  if (!registry) {
    throw new Error(`Unsupported ecosystem "${ecosystem}" (supported: ${Object.values(ECOSYSTEMS).join(', ')})`);
  }
  return registry;
}

/**
 * Read and parse a package.json, returning a flat array of dependencies:
 *   { name, versionRange, source }
 *
 * `source` identifies which dependency section the entry came from
 * (dependencies, devDependencies, optionalDependencies,
 * peerDependencies).
 */
export async function parsePackageJson(path) {
  const raw = await readFile(path, 'utf8');
  let doc;
  try {
    doc = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Failed to parse ${path}: ${error.message}`);
  }

  const out = [];
  const sections = [
    'dependencies',
    'devDependencies',
    'optionalDependencies',
    'peerDependencies',
  ];

  for (const section of sections) {
    const deps = doc[section];
    if (!deps || typeof deps !== 'object' || Array.isArray(deps)) {
      continue;
    }
    for (const [name, versionRange] of Object.entries(deps)) {
      out.push({ name, versionRange, source: section });
    }
  }

  return out;
}

/**
 * Read and parse a requirements.txt, returning dependency entries:
 *   { name, versionRange, source: 'requirements' }
 */
export async function parseRequirementsFile(path) {
  const raw = await readFile(path, 'utf8');
  return parseRequirements(raw);
}

/**
 * Read and parse a pyproject.toml, returning dependency entries from the
 * [project.dependencies] and [tool.poetry.dependencies] sections:
 *   { name, versionRange, source }
 */
export async function parsePyprojectFile(path) {
  const raw = await readFile(path, 'utf8');
  return parsePyproject(raw);
}

/**
 * Detect which ecosystem a manifest file belongs to, from its
 * name/extension:
 *   package.json        -> npm
 *   requirements.txt    -> pip
 *   pyproject.toml      -> pip
 *
 * Returns null when the file type is unrecognized (the caller can then
 * ask for an explicit --ecosystem override).
 */
export function detectEcosystem(filePath) {
  const base = path.basename(filePath).toLowerCase();
  if (base === 'package.json') return ECOSYSTEMS.NPM;
  if (base === 'requirements.txt' || base === 'pyproject.toml') return ECOSYSTEMS.PIP;

  // Lenient extension-based fallbacks for non-canonical names.
  const ext = path.extname(base);
  if (ext === '.json') return ECOSYSTEMS.NPM;
  if (ext === '.txt' || ext === '.toml') return ECOSYSTEMS.PIP;
  return null;
}

/**
 * Evaluate a single package name against the slopsquatting signals.
 *
 * The existence check is the hard, deterministic gate:
 *  - Doesn't exist          -> CRITICAL immediately. This is the core
 *    slopsquatting signal: an agent (or human) may have hallucinated the
 *    name, and an attacker may have registered it (or could) to catch
 *    that exact install.
 *  - Exists                 -> run age, downloads, and (conditionally)
 *    mashup checks; WARNING with accumulated reasons if any fired,
 *    otherwise OK.
 *
 * Options:
 *   ecosystem        - "npm" (default) or "pip"; selects the registry
 *                      client. npm behavior is byte-for-byte identical
 *                      to the pre-Python implementation.
 *   skipMashupCheck  - skips the expensive per-segment search / name-list
 *                      mashup heuristic (defaults to false)
 */
export async function evaluatePackage(name, { skipMashupCheck = false, ecosystem = ECOSYSTEMS.NPM } = {}) {
  const registry = getRegistry(ecosystem);
  const metadata = await registry.fetchPackageMetadata(name);

  if (metadata.exists === null) {
    return {
      name,
      severity: SEVERITY.CRITICAL,
      reasons: [
        registry.lookupFailedReason(metadata.error?.message ?? 'unknown error'),
      ],
    };
  }

  if (metadata.exists === false) {
    return {
      name,
      severity: SEVERITY.CRITICAL,
      reasons: [registry.notFoundReason(name)],
    };
  }

  // The package exists — run the secondary heuristics.
  const createdDate = registry.getCreatedDate(metadata.data);
  const { downloads, low } = await registry.getDownloadsSignal(name);

  const reasons = [];

  if (isRecentlyRegistered(createdDate)) {
    const when = createdDate ? createdDate.toISOString() : 'unknown';
    reasons.push(
      `Registered within the last 30 days (created ${when}). Newly registered packages are prime slopsquatting territory.`
    );
  }

  if (low) {
    const shown = downloads === null ? registry.lowDownloadsNullPhrase : downloads;
    reasons.push(
      `Near-zero weekly downloads (${shown}). Legitimate packages usually attract some installs quickly; attackers' fresh registrations do not.`
    );
  }

  // The mashup check is the most expensive (multiple npm search calls),
  // so only run it when the package already looks new or unpopular.
  if (!skipMashupCheck && (isRecentlyRegistered(createdDate) || low)) {
    try {
      const mashupReasons = await registry.checkMashupPattern(name);
      if (mashupReasons.length > 0) {
        reasons.push(registry.mashupMessage(mashupReasons));
      }
    } catch {
      // Mashup check is best-effort; a search failure shouldn't crash
      // the scan.
    }
  }

  if (reasons.length > 0) {
    return { name, severity: SEVERITY.WARNING, reasons };
  }

  return {
    name,
    severity: SEVERITY.OK,
    reasons: ['Package exists and passes all suspicion heuristics.'],
  };
}

/**
 * Evaluate a list of dependencies with bounded concurrency.
 *
 * Uses a simple worker-pool pattern (a fixed set of in-flight promises
 * feeding from a queue) rather than awaiting everything at once, so large
 * lockfiles don't hammer the registry.
 *
 * Returns results in the same order as the input `deps` list.
 */
export async function scanDependencies(deps, { concurrency = 8, skipMashupCheck = false, ecosystem = ECOSYSTEMS.NPM } = {}) {
  const workerCount = Math.max(1, Math.floor(concurrency) || 1);

  const results = new Array(deps.length);
  let nextIndex = 0;

  async function worker() {
    while (nextIndex < deps.length) {
      const index = nextIndex;
      nextIndex += 1;
      const dep = deps[index];
      try {
        results[index] = await evaluatePackage(dep.name, { skipMashupCheck, ecosystem });
      } catch (error) {
        results[index] = {
          name: dep.name,
          severity: SEVERITY.CRITICAL,
          reasons: [`Evaluation failed: ${error.message}`],
        };
      }
    }
  }

  const workers = [];
  for (let i = 0; i < workerCount; i++) {
    workers.push(worker());
  }
  await Promise.all(workers);

  return results;
}

/**
 * Convenience wrapper: parse a package.json file and scan all of its
 * dependencies.
 */
export async function scanPackageJsonFile(path, options = {}) {
  const deps = await parsePackageJson(path);
  const results = await scanDependencies(deps, options);
  return { path, deps, results };
}

/**
 * Convenience wrapper: parse a requirements.txt file and scan all of its
 * dependencies against PyPI.
 */
export async function scanRequirementsFile(path, options = {}) {
  const deps = await parseRequirementsFile(path);
  const results = await scanDependencies(deps, { ...options, ecosystem: ECOSYSTEMS.PIP });
  return { path, deps, results };
}

/**
 * Convenience wrapper: parse a pyproject.toml file and scan its
 * dependencies against PyPI.
 */
export async function scanPyprojectFile(path, options = {}) {
  const deps = await parsePyprojectFile(path);
  const results = await scanDependencies(deps, { ...options, ecosystem: ECOSYSTEMS.PIP });
  return { path, deps, results };
}

/**
 * Detect the ecosystem from the file name and dispatch to the right
 * parser + scanner. Used by the `scan` CLI command.
 *
 * Options:
 *   ecosystem   - explicit override (npm | pip); skips auto-detection
 *   ...rest     - forwarded to scanDependencies (concurrency, etc.)
 */
export async function scanManifestFile(filePath, options = {}) {
  const ecosystem = options.ecosystem || detectEcosystem(filePath);
  if (!ecosystem) {
    throw new Error(
      `Cannot detect ecosystem for ${filePath} (expected package.json, requirements.txt, or pyproject.toml). ` +
      `Pass --ecosystem npm|pip explicitly.`
    );
  }

  if (ecosystem === ECOSYSTEMS.NPM) {
    return scanPackageJsonFile(filePath, options);
  }

  const base = path.basename(filePath).toLowerCase();
  if (base === 'requirements.txt') {
    return scanRequirementsFile(filePath, options);
  }
  if (base === 'pyproject.toml') {
    return scanPyprojectFile(filePath, options);
  }

  // Extension-based fallback for pip manifests with non-canonical names.
  return path.extname(base) === '.toml'
    ? scanPyprojectFile(filePath, options)
    : scanRequirementsFile(filePath, options);
}