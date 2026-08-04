/**
 * Thin client around the public PyPI APIs.
 *
 * - Package metadata: https://pypi.org/pypi/<name>/json
 * - Recent downloads: https://pypistats.org/api/packages/<name>/recent
 *
 * NOTE: pypistats.org is a *third-party* stats mirror, not an official
 * PyPI API. It is used purely for the download-count heuristic because
 * PyPI itself exposes no download counts on the JSON API. Failures there
 * degrade gracefully (return null -> treated as suspicious/low downloads)
 * rather than erroring out a scan.
 *
 * Both lookups are cached in-process so a name is never queried twice in
 * one run (mirrors src/registry.js).
 */

const PYPI_URL = 'https://pypi.org/pypi/';
const PYPI_STATS_URL = 'https://pypistats.org/api/packages/';

const REQUEST_TIMEOUT_MS = 10_000;

const metadataCache = new Map();
const downloadsCache = new Map();

/**
 * URL-encode a package name for use in a registry path.
 *
 * PyPI normalizes case/underscores/hyphens server-side, so a plain
 * encodeURIComponent is sufficient (there is no scoped-name concept like
 * npm's `@scope/name`).
 */
function encodePackageName(name) {
  return encodeURIComponent(name);
}

async function fetchWithTimeout(url) {
  const response = await fetch(url, {
    headers: {
      'User-Agent': 'slopsquat-guard/0.1.0 (https://npmjs.com/package/slopsquat-guard)',
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  return response;
}

/**
 * GET https://pypi.org/pypi/<name>/json
 *
 * Returns:
 *   { exists: true,  data }   on 200 — the full PyPI JSON document
 *   { exists: false }         on 404 — the package is not registered
 *   { exists: null,  error }  on any other failure (network, 5xx, timeout)
 *
 * Results are cached: a name is never looked up twice in one run.
 */
export async function fetchPackageMetadata(name) {
  if (!name || typeof name !== 'string') {
    return { exists: null, error: new TypeError('Package name must be a non-empty string') };
  }

  if (metadataCache.has(name)) {
    return metadataCache.get(name);
  }

  let result;
  try {
    const response = await fetchWithTimeout(`${PYPI_URL}${encodePackageName(name)}/json`);
    if (response.status === 404) {
      result = { exists: false };
    } else if (response.status === 200) {
      result = { exists: true, data: await response.json() };
    } else {
      result = { exists: null, error: new Error(`PyPI returned HTTP ${response.status} for ${name}`) };
    }
  } catch (error) {
    result = { exists: null, error };
  }

  metadataCache.set(name, result);
  return result;
}

/**
 * GET https://pypistats.org/api/packages/<name>/recent
 *
 * Returns the last-week download count, or `null` if the call fails.
 * Brand-new packages frequently 404 on this third-party mirror even
 * though their PyPI entry exists, so a `null` is a legitimate
 * (suspicious) outcome, not an exceptional condition — and because this
 * is a third-party mirror (not the official PyPI API), any failure here
 * must degrade gracefully rather than abort the scan.
 */
export async function fetchRecentDownloads(name) {
  if (!name || typeof name !== 'string') {
    return null;
  }

  if (downloadsCache.has(name)) {
    return downloadsCache.get(name);
  }

  let downloads = null;
  try {
    const response = await fetchWithTimeout(`${PYPI_STATS_URL}${encodePackageName(name)}/recent`);
    if (response.ok) {
      const body = await response.json();
      // The public API documents `downloads.last_week`; the `data.*` keys
      // are honored as a fallback so the client survives API drift.
      downloads =
        typeof body?.downloads?.last_week === 'number'
          ? body.downloads.last_week
          : typeof body?.data?.last_week === 'number'
            ? body.data.last_week
            : null;
    }
  } catch {
    downloads = null;
  }

  downloadsCache.set(name, downloads);
  return downloads;
}

/**
 * PyPI metadata has no single top-level creation timestamp like npm's
 * `time.created`. The closest deterministic proxy is the earliest
 * `upload_time` across every release file in the `releases` map
 * (PyPI upload times are UTC).
 *
 * Returns a Date, or null when no upload time is present/parseable.
 */
export function getCreatedDate(pypiData) {
  const releases = pypiData?.releases;
  if (!releases || typeof releases !== 'object') {
    return null;
  }

  let earliest = null;
  for (const files of Object.values(releases)) {
    if (!Array.isArray(files)) continue;
    for (const file of files) {
      if (!file?.upload_time) continue;
      const date = parseUploadTime(file.upload_time);
      if (date && (!earliest || date < earliest)) {
        earliest = date;
      }
    }
  }
  return earliest;
}

/**
 * PyPI `upload_time` values look like "2020-01-02T03:04:05" with no
 * timezone suffix (PyPI stores them as UTC). Normalize to an explicit Z
 * so `new Date()` parses them as UTC rather than the local zone.
 */
function parseUploadTime(value) {
  const text = String(value).trim();
  const normalized = /(?:Z|[+-]\d{2}:\d{2})$/.test(text) ? text : `${text}Z`;
  const date = new Date(normalized);
  return Number.isNaN(date.getTime()) ? null : date;
}

export { encodePackageName };