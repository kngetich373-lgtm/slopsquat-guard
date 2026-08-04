import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildMcpServer } from '../mcp/server.js';

/** Extract the first text block from an MCP CallToolResult. */
function firstText(result) {
  const textBlock = result.content.find((block) => block.type === 'text');
  assert.ok(textBlock, 'expected a text content block');
  return textBlock.text;
}

/**
 * Connect a real MCP Client to the built server over an in-memory transport
 * pair, so tools/list and tools/call exercise the full SDK request path
 * without spawning any subprocess.
 */
async function withClient(server, fn) {
  const client = new Client({ name: 'slopsquat-guard-test', version: '0.0.0' });
  try {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    await fn(client);
  } finally {
    await client.close();
  }
}

test('tools/list exposes check_package and scan_manifest with agent-oriented descriptions', async () => {
  const server = buildMcpServer();
  await withClient(server, async (client) => {
    const { tools } = await client.listTools();
    const names = tools.map((tool) => tool.name).sort();
    assert.deepEqual(names, ['check_package', 'scan_manifest']);

    const check = tools.find((tool) => tool.name === 'check_package');
    assert.match(check.description, /BEFORE running `npm install <name>`/);
    assert.match(check.description, /do NOT install/);

    const scan = tools.find((tool) => tool.name === 'scan_manifest');
    assert.match(scan.description, /AFTER generating or modifying a package\.json/);
    assert.match(scan.description, /BEFORE committing/);
  });
});

test('check_package returns the evaluatePackage result for a CRITICAL name', async () => {
  const evaluate = async (name) => ({
    name,
    severity: 'CRITICAL',
    reasons: [`Package "${name}" does not exist on the npm registry`],
  });
  const server = buildMcpServer({ evaluate });
  await withClient(server, async (client) => {
    const result = await client.callTool({
      name: 'check_package',
      arguments: { name: 'left-pad-fake-hypothetical' },
    });
    assert.equal(result.isError, undefined);
    const payload = JSON.parse(firstText(result));
    assert.equal(payload.name, 'left-pad-fake-hypothetical');
    assert.equal(payload.severity, 'CRITICAL');
    assert.match(payload.reasons[0], /does not exist/);
  });
});

test('check_package rejects an unsupported ecosystem at schema validation', async () => {
  const server = buildMcpServer({
    evaluate: async () => {
      throw new Error('evaluate should not be called');
    },
  });
  await withClient(server, async (client) => {
    const result = await client.callTool({
      name: 'check_package',
      arguments: { name: 'left-pad', ecosystem: 'python' },
    });
    assert.equal(result.isError, true);
    const message = firstText(result);
    assert.match(message, /Invalid arguments for tool check_package/);
    assert.match(message, /Invalid enum value/);
  });
});

test('scan_manifest resolves relative paths against rootDir and reports summary + results', async () => {
  const scanManifest = async (resolvedPath) => ({
    path: resolvedPath,
    deps: ['left-pad'],
    results: [
      { name: 'left-pad', severity: 'OK', reasons: ['Well-established package with high downloads'] },
    ],
  });
  const rootDir = '/srv/repos/example';
  const server = buildMcpServer({ scanManifest, rootDir });
  await withClient(server, async (client) => {
    const result = await client.callTool({
      name: 'scan_manifest',
      arguments: { path: 'package.json' },
    });
    assert.equal(result.isError, undefined);
    const payload = JSON.parse(firstText(result));
    assert.equal(payload.path, path.join(rootDir, 'package.json'));
    assert.equal(payload.dependencyCount, 1);
    assert.equal(payload.summary.critical, 0);
    assert.equal(payload.results[0].severity, 'OK');
  });
});

test('scan_manifest surfaces an unreadable manifest as a tool error', async () => {
  const server = buildMcpServer({
    scanManifest: async () => {
      throw new Error('ENOENT: no such file');
    },
  });
  await withClient(server, async (client) => {
    const result = await client.callTool({
      name: 'scan_manifest',
      arguments: { path: '/nonexistent/package.json' },
    });
    assert.equal(result.isError, true);
    assert.match(firstText(result), /Failed to scan/);
  });
});