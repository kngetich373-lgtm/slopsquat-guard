import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluatePackage, SEVERITY, ECOSYSTEMS } from '../src/scanner.js';
import { checkPythonMashupPattern, splitPackageName } from '../src/heuristics.js';
import { parseRequirements, splitRequirementLine } from '../src/parsers/requirements.js';
import { parsePyproject, parsePep508Dependency } from '../src/parsers/pyproject.js';

const PYPI_METADATA_URL_PREFIX = 'https://pypi.org/pypi/';
const PYPI_STATS_URL_PREFIX = 'https://pypistats.org/api/packages/';

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Mock global.fetch with a set of URL matchers.
 *
 * Each matcher: { test: string | RegExp, handler: () => Response }
 * Any unmocked URL resolves to an empty 200 (safety net, same pattern as
 * test/scanner.test.js).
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

/**
 * Build a realistic PyPI JSON document. `created` sets the earliest
 * release file's upload_time so getCreatedDate picks it up.
 */
function pypiDoc(name, { created = '2015-06-01T00:00:00' } = {}) {
  // The 2.0.0 release's upload_time is derived from `created` (+1 day) so
  // `created` is ALWAYS the earliest upload_time — getCreatedDate uses the
  // earliest release as the package-creation proxy, so a recent `created`
  // must not be shadowed by a later fixed date.
  const later = new Date(
    new Date(created).getTime() + 24 * 60 * 60 * 1000
  ).toISOString().slice(0, 19);
  return {
    info: { name },
    releases: {
      '1.0.0': [
        {
          filename: `${name}-1.0.0-py3-none-any.whl`,
          upload_time: created, // PyPI stores upload times without a zone (UTC)
        },
      ],
      '2.0.0': [
        {
          filename: `${name}-2.0.0-py3-none-any.whl`,
          upload_time: later,
        },
      ],
    },
    urls: [{ packagetype: 'bdist_wheel', upload_time: created }],
  };
}

function statsDoc(lastWeek) {
  return {
    category: 'system',
    package: 'requests',
    downloads: { last_day: 1, last_week: lastWeek, last_month: 2 },
  };
}

// ---------------------------------------------------------------------------
// requirements.txt parser
// ---------------------------------------------------------------------------

test('splitRequirementLine handles plain, pinned, range, and extras forms', () => {
  assert.deepEqual(splitRequirementLine('requests'), { name: 'requests', versionRange: '' });
  assert.deepEqual(splitRequirementLine('requests==2.31.0'), { name: 'requests', versionRange: '==2.31.0' });
  assert.deepEqual(splitRequirementLine('numpy>=1.24.3'), { name: 'numpy', versionRange: '>=1.24.3' });
  assert.deepEqual(splitRequirementLine('click~=8.1.7'), { name: 'click', versionRange: '~=8.1.7' });
  assert.deepEqual(splitRequirementLine('flask[async]==3.0'), { name: 'flask', versionRange: '==3.0' });
});

test('splitRequirementLine ignores comments, blanks, and -r includes', () => {
  assert.equal(splitRequirementLine('# comment'), null);
  assert.equal(splitRequirementLine('   '), null);
  assert.equal(splitRequirementLine('-r other.txt'), null);
});

test('parseRequirements extracts the full dependency list in order', () => {
  const content = [
    'requests==2.31.0',
    'numpy>=1.24.3  # pinned for ML',
    '',
    '# comment',
    'click~=8.1.7',
    'flask[async]>=3.0',
  ].join('\n');

  const deps = parseRequirements(content);
  assert.deepEqual(deps, [
    { name: 'requests', versionRange: '==2.31.0', source: 'requirements' },
    { name: 'numpy', versionRange: '>=1.24.3', source: 'requirements' },
    { name: 'click', versionRange: '~=8.1.7', source: 'requirements' },
    { name: 'flask', versionRange: '>=3.0', source: 'requirements' },
  ]);
});

// ---------------------------------------------------------------------------
// pyproject.toml parser
// ---------------------------------------------------------------------------

test('parsePyproject extracts [project.dependencies] and [tool.poetry.dependencies]', () => {
  const content = `
[build-system]
requires = ["setuptools>=68"]
build-backend = "setuptools.build_meta"

[project]
name = "demo"
version = "0.0.0"
dependencies = [
  "requests>=2.31.0",
  'importlib-metadata; python_version < "3.12"',
]

[tool.poetry.dependencies]
python = "^3.11"
click = "^8.1.7"
flask = { version = "^3.0", extras = ["async"] }
`;

  const deps = parsePyproject(content);
  assert.deepEqual(deps, [
    { name: 'requests', versionRange: '>=2.31.0', source: 'project.dependencies' },
    { name: 'importlib-metadata', versionRange: '', source: 'project.dependencies' },
    { name: 'click', versionRange: '^8.1.7', source: 'tool.poetry.dependencies' },
    { name: 'flask', versionRange: '^3.0', source: 'tool.poetry.dependencies' },
  ]);
});

test('parsePyproject skips the poetry python key (not a real package)', () => {
  const deps = parsePyproject(`
[tool.poetry.dependencies]
python = "^3.11"
requests = "^2.31.0"
`);
  assert.deepEqual(deps, [
    { name: 'requests', versionRange: '^2.31.0', source: 'tool.poetry.dependencies' },
  ]);
});

test('parsePep508Dependency strips environment markers and extras', () => {
  assert.deepEqual(parsePep508Dependency('flask[async]>=3.0'), { name: 'flask', versionRange: '>=3.0' });
  assert.deepEqual(parsePep508Dependency('importlib-metadata; python_version < "3.8"'), {
    name: 'importlib-metadata',
    versionRange: '',
  });
});

// ---------------------------------------------------------------------------
// Python mashup heuristic (bundled list, offline)
// ---------------------------------------------------------------------------

test('checkPythonMashupPattern flags a name echoing two popular PyPI packages', () => {
  const reasons = checkPythonMashupPattern('mashup-numpy-requests');
  assert.ok(reasons.length > 0, 'expected a mashup warning');
  assert.ok(reasons.some((r) => r.includes('numpy')));
  assert.ok(reasons.some((r) => r.includes('requests')));
});

test('checkPythonMashupPattern returns [] for a single-segment name', () => {
  assert.deepEqual(checkPythonMashupPattern('requests'), []);
  assert.deepEqual(checkPythonMashupPattern('some-random-name'), []);
});

test('splitPackageName handles the snake/kebab/camel forms used by PyPI names', () => {
  assert.deepEqual(splitPackageName('fast_json_parser'), ['fast', 'json', 'parser']);
  assert.deepEqual(splitPackageName('numpy-requests'), ['numpy', 'requests']);
  assert.deepEqual(splitPackageName('openpyxl'), ['openpyxl']);
});

// ---------------------------------------------------------------------------
// Nonexistent package -> CRITICAL (pip ecosystem)
// ---------------------------------------------------------------------------

test('a package that does not exist on PyPI is CRITICAL', async (t) => {
  const name = 'totally-fake-pypi-pkg-9f2a';

  mockFetch(t, [
    {
      test: `${PYPI_METADATA_URL_PREFIX}${name}/json`,
      handler: () => new Response('Not Found', { status: 404 }),
    },
  ]);

  const result = await evaluatePackage(name, { ecosystem: ECOSYSTEMS.PIP });

  assert.equal(result.name, name);
  assert.equal(result.severity, SEVERITY.CRITICAL);
  assert.match(result.reasons[0], /does not exist on PyPI/);
});

// ---------------------------------------------------------------------------
// Well-established PyPI package -> OK
// ---------------------------------------------------------------------------

test('a well-established PyPI package with high downloads is OK', async (t) => {
  const name = 'requests';

  mockFetch(t, [
    {
      test: `${PYPI_METADATA_URL_PREFIX}${name}/json`,
      handler: () => jsonResponse(pypiDoc(name)),
    },
    {
      test: `${PYPI_STATS_URL_PREFIX}${name}/recent`,
      handler: () => jsonResponse(statsDoc(25_000_000)),
    },
  ]);

  // Give the mocked fetch a tick to settle; old+popular should not
  // trigger the (offline) mashup check.
  await delay(10);

  const result = await evaluatePackage(name, { ecosystem: ECOSYSTEMS.PIP });

  assert.equal(result.severity, SEVERITY.OK);
  assert.equal(result.reasons.length, 1);
  assert.match(result.reasons[0], /passes all suspicion heuristics/);
});

// ---------------------------------------------------------------------------
// Recently-registered low-download PyPI package -> WARNING, and pypistats
// failures degrade gracefully instead of erroring
// ---------------------------------------------------------------------------

test('a recently-registered, low-download PyPI package is WARNING', async (t) => {
  const name = 'fresh-pypi-pkg';

  const recentCreated = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString().slice(0, 19);

  mockFetch(t, [
    {
      test: `${PYPI_METADATA_URL_PREFIX}${name}/json`,
      handler: () => jsonResponse(pypiDoc(name, { created: recentCreated })),
    },
    {
      test: `${PYPI_STATS_URL_PREFIX}${name}/recent`,
      handler: () => jsonResponse(statsDoc(3)),
    },
  ]);

  const result = await evaluatePackage(name, { ecosystem: ECOSYSTEMS.PIP });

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

test('pypistats mirror failure degrades to a WARNING instead of erroring (third-party stats)', async (t) => {
  const name = 'stats-down-pkg';
  const recentCreated = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString().slice(0, 19);

  mockFetch(t, [
    {
      test: `${PYPI_METADATA_URL_PREFIX}${name}/json`,
      handler: () => jsonResponse(pypiDoc(name, { created: recentCreated })),
    },
    // The third-party stats mirror is down — a 500/network failure must
    // NOT crash the scan; it degrades to a low-downloads WARNING.
    {
      test: `${PYPI_STATS_URL_PREFIX}${name}/recent`,
      handler: () => new Response('Service Unavailable', { status: 503 }),
    },
  ]);

  const result = await evaluatePackage(name, { ecosystem: ECOSYSTEMS.PIP });

  assert.equal(result.severity, SEVERITY.WARNING);
  assert.ok(
    result.reasons.some((r) => /Near-zero weekly downloads/.test(r)),
    'a failed stats call should be treated as suspicious, not fatal'
  );
});