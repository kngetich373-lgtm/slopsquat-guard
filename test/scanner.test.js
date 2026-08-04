import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluatePackage, SEVERITY } from '../src/scanner.js';

const METADATA_URL_PREFIX = 'https://registry.npmjs.org/';
const DOWNLOADS_URL_PREFIX = 'https://api.npmjs.org/downloads/point/last-week/';
const SEARCH_URL_PREFIX = 'https://registry.npmjs.org/-/v1/search';

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Mock global.fetch with a set of URL matchers.
 *
 * Each matcher: { test: string | RegExp, handler: () => Response }
 * Any unmocked URL resolves to an empty 200 (safety net for the mashup
 * search calls).
 */
function mockFetch(t, matchers) {
  t.mock.method(globalThis, 'fetch', async (url) => {
    const text = String(url);
    for (const matcher of matchers) {
      const matches =
        typeof matcher.test === 'string'
          ? text === matcher.test
          : matcher.test.test(text);
      if (matches) {
        return matcher.handler();
      }
    }
    return new Response(JSON.stringify({}), { status: 200 });
  });
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

// ---------------------------------------------------------------------------
// Nonexistent package -> CRITICAL
// ---------------------------------------------------------------------------
test('a package that does not exist on the registry is CRITICAL', async (t) => {
  const name = 'totally-fake-nonexistent-pkg-8f3a';

  mockFetch(t, [
    {
      test: `${METADATA_URL_PREFIX}${name}`,
      handler: () => new Response('Not Found', { status: 404 }),
    },
  ]);

  const result = await evaluatePackage(name);

  assert.equal(result.name, name);
  assert.equal(result.severity, SEVERITY.CRITICAL);
  assert.ok(result.reasons.length > 0);
  assert.match(result.reasons[0], /does not exist on the npm registry/);
});

// ---------------------------------------------------------------------------
// Well-established package -> OK
// ---------------------------------------------------------------------------
test('a well-established package with high downloads is OK', async (t) => {
  const name = 'well-established-pkg';

  mockFetch(t, [
    {
      test: `${METADATA_URL_PREFIX}${name}`,
      handler: () =>
        jsonResponse({
          name,
          time: { created: '2015-06-01T00:00:00.000Z' }, // 10+ years old
        }),
    },
    {
      test: `${DOWNLOADS_URL_PREFIX}${name}`,
      handler: () => jsonResponse({ downloads: 25_000_000 }),
    },
  ]);

  // Give the mocked fetch a tick to settle; the old+popular package
  // should not trigger the mashup search at all.
  await delay(10);

  const result = await evaluatePackage(name);

  assert.equal(result.severity, SEVERITY.OK);
  assert.equal(result.reasons.length, 1);
  assert.match(result.reasons[0], /passes all suspicion heuristics/);
});

// ---------------------------------------------------------------------------
// Recently-registered low-download package -> WARNING
// ---------------------------------------------------------------------------
test('a recently-registered, low-download package is WARNING', async (t) => {
  const name = 'fresh-suspicious-pkg';

  const recentCreated = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString();

  mockFetch(t, [
    {
      test: `${METADATA_URL_PREFIX}${name}`,
      handler: () =>
        jsonResponse({
          name,
          time: { created: recentCreated },
        }),
    },
    {
      test: `${DOWNLOADS_URL_PREFIX}${name}`,
      handler: () => jsonResponse({ downloads: 3 }),
    },
    {
      // The mashup heuristic fires because the package is new; return no
      // search results so only the age/downloads warnings accumulate.
      test: SEARCH_URL_PREFIX,
      handler: () => jsonResponse({ objects: [] }),
    },
  ]);

  const result = await evaluatePackage(name);

  assert.equal(result.severity, SEVERITY.WARNING);
  assert.ok(result.reasons.length >= 2, 'expected age and downloads warnings');
  assert.ok(
    result.reasons.some((r) => /Registered within the last 30 days/.test(r)),
    'expected a recency warning'
  );
  assert.ok(
    result.reasons.some((r) => /Near-zero weekly downloads/.test(r)),
    'expected a low-downloads warning'
  );
});