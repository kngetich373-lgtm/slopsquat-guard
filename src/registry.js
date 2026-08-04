/**
 * Thin client around the public npm APIs.
 *
 * - Registry metadata: https://registry.npmjs.org/<name>
 * - Weekly downloads:  https://api.npmjs.org/downloads/point/last-week/<name>
 *
 * Both are cached in-process so a name is never looked up twice in one run.
 */

const REGISTRY_URL = 'https://registry.npmjs.org/';
const DOWNLOADS_URL = 'https://api.npmjs.org/downloads/point/last-week/';

const REQUEST_TIMEOUT_MS = 10_000;

const metadataCache = new Map();
const downloadsCache = new Map();

/**
 * URL-encode a package name for use in a registry path.
 *
 * Scoped names like `@foo/bar` keep the `@` for the scope, the slash is
 * preserved, and only the name after the slash is encoded:
 *   `@foo/bar`        -> `@foo/bar`
 *   `@my-scope/weird name` -> `@my-scope/weird%20name`
 *   `left-pad`        -> `left-pad`
 */
function encodePackageName(name) {
  if (name.startsWith('@')) {
    const slash = name.indexOf('/');
    if (slash === -1) {
      // Malformed scoped name with no slash — encode defensively.
      return encodeURIComponent(name);
    }
    const scope = name.slice(0, slash); // e.g. "@foo"
    const rest = name.slice(slash + 1); // e.g. "bar"
    return `${scope}/${encodeURIComponent(rest)}`;
  }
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
 * GET https://registry.npmjs.org/<name>
 *
 * Returns:
 *   { exists: true,  data }   on 200 — the full JSON registry document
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
    const response = await fetchWithTimeout(`${REGISTRY_URL}${encodePackageName(name)}`);
    if (response.status === 404) {
      result = { exists: false };
    } else if (response.status === 200) {
      result = { exists: true, data: await response.json() };
    } else {
      result = { exists: null, error: new Error(`Registry returned HTTP ${response.status} for ${name}`) };
    }
  } catch (error) {
    result = { exists: null, error };
  }

  metadataCache.set(name, result);
  return result;
}

/**
 * GET https://api.npmjs.org/downloads/point/last-week/<name>
 *
 * Returns the `downloads` number, or `null` if the call fails. Brand-new
 * packages frequently 404 on this endpoint even though their registry
 * entry exists, so a `null` is a legitimate (suspicious) outcome, not an
 * exceptional condition.
 */
export async function fetchWeeklyDownloads(name) {
  if (!name || typeof name !== 'string') {
    return null;
  }

  if (downloadsCache.has(name)) {
    return downloadsCache.get(name);
  }

  let downloads = null;
  try {
    const response = await fetchWithTimeout(`${DOWNLOADS_URL}${encodePackageName(name)}`);
    if (response.ok) {
      const body = await response.json();
      downloads = typeof body.downloads === 'number' ? body.downloads : null;
    }
  } catch {
    downloads = null;
  }

  downloadsCache.set(name, downloads);
  return downloads;
}

/**
 * Extract the creation date from a registry document (`time.created`)
 * and return it as a Date, or null when unavailable.
 */
export function getCreatedDate(registryData) {
  const created = registryData?.time?.created;
  if (!created) return null;
  const date = new Date(created);
  return Number.isNaN(date.getTime()) ? null : date;
}

export { encodePackageName };