/**
 * Secondary suspicion scoring.
 *
 * These only run on packages that DO exist — the existence check itself is
 * the hard, deterministic gate and doesn't need heuristics.
 */

import { fetchWeeklyDownloads } from './registry.js';
import { fetchRecentDownloads } from './registries/pypi.js';
import { POPULAR_PYPI_PACKAGES } from './pypi-popular.js';

export const RECENT_THRESHOLD_DAYS = 30;
export const LOW_DOWNLOAD_THRESHOLD = 50;
export const MIN_SEGMENT_LENGTH = 3;
export const MASHUP_SEARCH_URL =
  'https://registry.npmjs.org/-/v1/search?text=<segment>&size=5&popularity=1.0';

/**
 * A package is "recently registered" if its creation date is within the
 * last `thresholdDays` days.
 */
export function isRecentlyRegistered(createdDate, thresholdDays = RECENT_THRESHOLD_DAYS) {
  if (!(createdDate instanceof Date) || Number.isNaN(createdDate.getTime())) {
    return false;
  }
  const ageMs = Date.now() - createdDate.getTime();
  return ageMs >= 0 && ageMs <= thresholdDays * 24 * 60 * 60 * 1000;
}

/**
 * A package has "low downloads" if its weekly download count stays under
 * the threshold. A `null` value (e.g. downloads API 404s — common for
 * brand-new packages) also counts as suspicious.
 */
export function hasLowDownloads(weeklyDownloads, threshold = LOW_DOWNLOAD_THRESHOLD) {
  if (weeklyDownloads === null || weeklyDownloads === undefined) {
    return true;
  }
  return weeklyDownloads < threshold;
}

/**
 * Split a package name into meaningful segments.
 *
 * Handles kebab-case, snake_case, and camelCase (plus PascalCase):
 *   "react-codeshift"        -> ["react", "codeshift"]
 *   "fast_json_parser"       -> ["fast", "json", "parser"]
 *   "expressRateLimiter"     -> ["express", "rate", "limiter"]
 *   "@scope/react-codeshift" -> ["react", "codeshift"]  (scope dropped)
 */
export function splitPackageName(name) {
  // Scoped names: operate on the part after the scope.
  const unscoped = name.startsWith('@') && name.includes('/') ? name.slice(name.indexOf('/') + 1) : name;

  return unscoped
    .split(/[-_]+/)                // kebab-case / snake_case
    .flatMap((part) =>
      // camelCase / PascalCase: split on lower->upper boundaries, then
      // also handle acronyms followed by a word (e.g. "JSONParser").
      part
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
        .split(/\s+/)
    )
    .map((s) => s.toLowerCase())
    .filter(Boolean);
}

/**
 * Classic Levenshtein distance between two strings.
 */
export function levenshteinDistance(a, b) {
  const m = a.length;
  const n = b.length;

  if (m === 0) return n;
  if (n === 0) return m;

  // Two-row rolling DP — O(min(m, n)) memory.
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  let curr = new Array(n + 1);

  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(
        prev[j] + 1,      // deletion
        curr[j - 1] + 1,  // insertion
        prev[j - 1] + cost // substitution
      );
    }
    [prev, curr] = [curr, prev];
  }

  return prev[n];
}

/**
 * Check whether a candidate name "echoes" a package name from search
 * results: exact substring match, or Levenshtein distance <= 2.
 */
export function nameEchoesSegment(candidateName, segment) {
  const candidate = candidateName.toLowerCase();
  if (candidate.includes(segment)) return true;
  return levenshteinDistance(candidate, segment) <= 2;
}

/**
 * Query the npm search endpoint for a single segment and return the list
 * of popular package names that echo it.
 *
 * `popularity=1.0` biases results toward widely-used packages; only the
 * top 5 results are considered.
 */
async function searchPopularMatches(segment) {
  const url = MASHUP_SEARCH_URL.replace('<segment>', encodeURIComponent(segment));
  const response = await fetch(url, {
    headers: {
      'User-Agent': 'slopsquat-guard/0.1.0 (https://npmjs.com/package/slopsquat-guard)',
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    return [];
  }
  const body = await response.json();
  const results = Array.isArray(body?.objects) ? body.objects : [];
  return results
    .map((obj) => obj?.package?.name)
    .filter((packageName) => typeof packageName === 'string' && packageName.length > 0)
    .filter((packageName) => nameEchoesSegment(packageName, segment));
}

/**
 * Check if a package name looks like a mashup of two or more popular real
 * package names.
 *
 * Example: "react-codeshift" echoes both "react" (exact segment) and
 * "jscodeshift" (Levenshtein distance 2), so it flags as a likely mashup.
 *
 * This is the most expensive heuristic (one npm search call per segment),
 * so callers should only invoke it when the package already looks new or
 * unpopular.
 *
 * Returns an array of explanation strings (empty when no mashup detected).
 */
export async function checkMashupPattern(packageName, { onSearch } = {}) {
  const segments = splitPackageName(packageName);
  const candidates = segments.filter((s) => s.length >= MIN_SEGMENT_LENGTH);

  if (candidates.length < 2) {
    return [];
  }

  const echoes = [];
  for (const segment of candidates) {
    const matches = await searchPopularMatches(segment);
    if (matches.length > 0) {
      // Only the closest echo matters for the explanation.
      const best = matches.sort((a, b) => a.length - b.length)[0];
      echoes.push({ segment, packageName: best });
    }
  }

  // A mashup name is one where at least TWO *distinct* segments each echo
  // a *different* popular real package.
  const distinctPackages = new Set(echoes.map((e) => e.packageName));
  if (distinctPackages.size < 2) {
    return [];
  }

  return echoes.map(
    (e) => `segment "${e.segment}" echoes popular package "${e.packageName}"`
  );
}

/**
 * Convenience helper: compute the low-downloads signal (used by the
 * scanner, keeps the registry fetch logic in one place).
 */
export async function getWeeklyDownloadsSignal(name) {
  const downloads = await fetchWeeklyDownloads(name);
  const low = hasLowDownloads(downloads);
  return { downloads, low };
}

// ---------------------------------------------------------------------------
// Python / PyPI equivalents
// ---------------------------------------------------------------------------

/**
 * Convenience helper: compute the low-downloads signal for a PyPI package.
 *
 * NOTE: this reads from the third-party pypistats.org mirror (see
 * src/registries/pypi.js). Failures degrade to `downloads: null`, which
 * `hasLowDownloads` treats as suspicious — the scan never errors out on a
 * stats-mirror outage.
 */
export async function getPythonDownloadsSignal(name) {
  const downloads = await fetchRecentDownloads(name);
  const low = hasLowDownloads(downloads);
  return { downloads, low };
}

/**
 * Check if a package name looks like a mashup of two or more popular real
 * PyPI package names, using the bundled POPULAR_PYPI_PACKAGES list.
 *
 * Why a bundled list? PyPI's official search API (the XML-RPC `search`
 * method) was deprecated in 2022 and removed in 2023; there is no live
 * JSON search endpoint on pypi.org. The recommended alternatives (the
 * simple-index JSONL catalog snapshots, or the public BigQuery dataset)
 * are far too heavy — or require credentials — for a per-scan heuristic.
 * A static list of ~200 mainstream packages is a deliberate tradeoff:
 * it catches the names an AI agent is most likely to echo (the popular
 * ones), needs zero network calls, and never 404s or rate-limits. See
 * src/pypi-popular.js for the full discussion.
 *
 * Mirrors checkMashupPattern's npm logic: a name is a mashup when at
 * least TWO distinct segments each echo a DIFFERENT popular package.
 *
 * Example: "numpy-requests" -> segments ["numpy", "requests"] echo
 * "numpy" and "requests" -> flagged.
 *
 * Synchronous and offline — safer and cheaper than the npm equivalent.
 */
export function checkPythonMashupPattern(packageName) {
  const segments = splitPackageName(packageName);
  const candidates = segments.filter((s) => s.length >= MIN_SEGMENT_LENGTH);

  if (candidates.length < 2) {
    return [];
  }

  // PyPI normalizes case/underscores/hyphens server-side; our list is
  // already lowercase/hyphenated, but normalize defensively anyway.
  const normalizedList = POPULAR_PYPI_PACKAGES.map((n) => n.toLowerCase());

  const echoes = [];
  for (const segment of candidates) {
    const matches = normalizedList.filter((pkg) => nameEchoesSegment(pkg, segment));
    if (matches.length > 0) {
      // Only the closest echo matters for the explanation.
      const best = matches.sort((a, b) => a.length - b.length)[0];
      echoes.push({ segment, packageName: best });
    }
  }

  const distinctPackages = new Set(echoes.map((e) => e.packageName));
  if (distinctPackages.size < 2) {
    return [];
  }

  return echoes.map(
    (e) => `segment "${e.segment}" echoes popular PyPI package "${e.packageName}"`
  );
}
