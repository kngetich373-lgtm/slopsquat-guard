import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guardInstall, parseInstallArgs, runInstall } from '../src/install.js';
import { SEVERITY } from '../src/scanner.js';

// ---------------------------------------------------------------------------
// parseInstallArgs
// ---------------------------------------------------------------------------

test('parseInstallArgs extracts bare names and forwards the original specs', () => {
  const { packageNames, forwardArgs } = parseInstallArgs([
    'install',
    'left-pad',
    'react@^18.2.0',
    '@scope/pkg@1.2.3',
    '--save-dev',
    '--registry',
    'https://registry.example.com',
    'express',
  ]);

  assert.deepEqual(packageNames, ['left-pad', 'react', '@scope/pkg', 'express']);
  assert.deepEqual(forwardArgs, [
    'left-pad',
    'react@^18.2.0',
    '@scope/pkg@1.2.3',
    '--save-dev',
    '--registry',
    'https://registry.example.com',
    'express',
  ]);
});

test('parseInstallArgs consumes --force and drops the install/add verbs', () => {
  const { packageNames, forwardArgs } = parseInstallArgs([
    'install',
    '--force',
    'some-pkg',
    'add',
    'other-pkg',
  ]);

  assert.deepEqual(packageNames, ['some-pkg', 'other-pkg']);
  assert.deepEqual(forwardArgs, ['some-pkg', 'other-pkg']);
});

test('parseInstallArgs consumes --fast instead of forwarding it to the installer', () => {
  const { packageNames, forwardArgs } = parseInstallArgs([
    'install',
    'left-pad',
    '--fast',
    '--save-dev',
  ]);

  assert.deepEqual(packageNames, ['left-pad']);
  // --fast is a guard flag: it must NOT reach the real package manager.
  assert.deepEqual(forwardArgs, ['left-pad', '--save-dev']);
});

// ---------------------------------------------------------------------------
// guardInstall
// ---------------------------------------------------------------------------

function mockFetch(t, routes) {
  t.mock.method(globalThis, 'fetch', async (url) => {
    const text = String(url);
    for (const route of routes) {
      const match =
        typeof route.test === 'string' ? text === route.test : route.test.test(text);
      if (match) {
        const { status = 200, body } = route;
        return new Response(JSON.stringify(body ?? {}), {
          status,
          headers: { 'Content-Type': 'application/json' },
        });
      }
    }
    return new Response(JSON.stringify({}), { status: 200 });
  });
}

test('guardInstall blocks on a CRITICAL package and does not run the installer', async (t) => {
  const name = 'does-not-exist-pkg';
  mockFetch(t, [{ test: `https://registry.npmjs.org/${name}`, status: 404 }]);

  let installed = false;
  const log = [];
  const outcome = await guardInstall('npm', ['install', name], {
    log: (line) => log.push(line),
    run: () => {
      installed = true;
      return { code: 0 };
    },
  });

  assert.equal(installed, false, 'installer must not run when blocked');
  assert.equal(outcome.blocked, true);
  assert.equal(outcome.code, 1);
  assert.equal(outcome.results[0].severity, SEVERITY.CRITICAL);
  assert.ok(log.some((line) => line.includes('Install blocked')));
});

test('guardInstall runs the installer for safe packages and applies the right subcommand', async (t) => {
  const name = 'express';
  mockFetch(t, [
    {
      test: `https://registry.npmjs.org/${name}`,
      body: { name, time: { created: '2010-01-01T00:00:00.000Z' } },
    },
    {
      test: `https://api.npmjs.org/downloads/point/last-week/${name}`,
      body: { downloads: 9_000_000 },
    },
  ]);

  let received = null;
  const outcome = await guardInstall('pnpm', ['add', `${name}@4.19.2`], {
    run: (opts) => {
      received = opts;
      return { code: 0 };
    },
  });

  assert.equal(outcome.blocked, false);
  assert.equal(outcome.code, 0);
  assert.equal(outcome.results[0].severity, SEVERITY.OK);
  assert.ok(received, 'installer should have run');
  assert.equal(received.manager, 'pnpm');
  assert.deepEqual(received.forwardArgs, [`${name}@4.19.2`]);
});

test('guardInstall forwards --force override to allow the install', async (t) => {
  const name = 'does-not-exist-pkg';
  mockFetch(t, [{ test: `https://registry.npmjs.org/${name}`, status: 404 }]);

  let installed = false;
  const outcome = await guardInstall('npm', ['install', name, '--force'], {
    force: true,
    log: () => {},
    run: () => {
      installed = true;
      return { code: 0 };
    },
  });

  assert.equal(installed, true, 'installer should run when --force is supplied');
  assert.equal(outcome.blocked, false);
  assert.equal(outcome.code, 0);
});

test('guardInstall does not forward --fast to the real installer', async (t) => {
  const name = 'express';
  mockFetch(t, [
    {
      test: `https://registry.npmjs.org/${name}`,
      body: { name, time: { created: '2010-01-01T00:00:00.000Z' } },
    },
    {
      test: `https://api.npmjs.org/downloads/point/last-week/${name}`,
      body: { downloads: 9_000_000 },
    },
  ]);

  let received = null;
  const outcome = await guardInstall('npm', ['install', name, '--fast'], {
    skipMashupCheck: true,
    run: (opts) => {
      received = opts;
      return { code: 0 };
    },
  });

  assert.equal(outcome.blocked, false);
  assert.ok(received, 'installer should have run');
  assert.deepEqual(received.forwardArgs, [name], '--fast must not reach the installer');
});

// ---------------------------------------------------------------------------
// runInstall
// ---------------------------------------------------------------------------

test('runInstall spawns the real package manager binary, not a bare subcommand name', async () => {
  const spawned = [];
  const fakeChild = {
    on(event, handler) {
      if (event === 'close') {
        // Simulate the child exiting successfully.
        setTimeout(() => handler(0), 0);
      }
    },
  };

  const outcome = await runInstall({
    manager: 'npm',
    forwardArgs: ['left-pad'],
    cwd: '/tmp',
    env: process.env,
    spawnFn: (cmd, args, options) => {
      spawned.push({ cmd, args, options });
      return fakeChild;
    },
  });

  assert.equal(outcome.code, 0);
  assert.equal(spawned.length, 1, 'spawn should be called exactly once');
  // Regression: this is the real code path for spawning the *package manager*
  // binary ("npm"), with the install subcommand passed as an argument —
  // previously MANAGER_COMMANDS was ignored and the subcommand token
  // ("install") itself was treated as the binary, invoking coreutils install.
  assert.equal(spawned[0].cmd, 'npm');
  assert.deepEqual(spawned[0].args, ['install', 'left-pad']);
  assert.equal(spawned[0].options.shell, false);
});

test('runInstall maps pnpm and yarn to add with their own binaries', async () => {
  const spawned = [];
  const fakeChild = {
    on(event, handler) {
      if (event === 'close') setTimeout(() => handler(0), 0);
    },
  };

  for (const [manager, expectedCmd, expectedVerb] of [
    ['pnpm', 'pnpm', 'add'],
    ['yarn', 'yarn', 'add'],
  ]) {
    const outcome = await runInstall({
      manager,
      forwardArgs: ['react'],
      cwd: '/tmp',
      env: process.env,
      spawnFn: (cmd, args, options) => {
        spawned.push({ manager, cmd, args });
        return fakeChild;
      },
    });
    assert.equal(outcome.code, 0);
    const call = spawned.find((s) => s.manager === manager);
    assert.equal(call.cmd, expectedCmd, `${manager} must spawn its own binary`);
    assert.deepEqual(call.args, [expectedVerb, 'react']);
  }
});
