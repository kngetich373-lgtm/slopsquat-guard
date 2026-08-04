/**
 * slopsquat-guard MCP server.
 *
 * Exposes the scanner's existing evaluation logic to coding agents as MCP
 * tools, so an agent can check a package name BEFORE running `npm install`
 * and scan a generated/modified package.json BEFORE committing it — putting
 * the slopsquatting defense inside the agent's own tool-use loop rather
 * than relying on CI to catch a hallucinated name after the fact.
 *
 * Uses the official @modelcontextprotocol/sdk over stdio.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import path from 'node:path';
import { evaluatePackage, scanPackageJsonFile } from '../src/scanner.js';
import { summarizeResults } from '../src/report.js';

/**
 * Build the MCP server with the two exposed tools.
 *
 * Dependencies are injectable for tests (evaluate / scanManifest / rootDir).
 * `rootDir` is the base directory for resolving relative manifest paths —
 * defaults to the current working directory of the spawned process.
 */
export function buildMcpServer({
  evaluate = evaluatePackage,
  scanManifest = scanPackageJsonFile,
  rootDir = process.cwd(),
} = {}) {
  const server = new McpServer(
    {
      name: 'slopsquat-guard',
      version: '0.1.0',
    },
    {
      capabilities: { tools: {} },
    }
  );

  server.registerTool(
    'check_package',
    {
      title: 'Check a package name for slopsquatting signals',
      description:
        'Evaluate a single npm package name against slopsquatting signals (existence gate + suspicion heuristics). ' +
        'Call this BEFORE running `npm install <name>` for any package you were not explicitly told to install by the ' +
        "user — especially if you're not fully certain the package name is correct, or if the name sounds plausible but " +
        "you haven't seen it before. A CRITICAL result means the package does not exist on the npm registry (or couldn't " +
        'be verified), which is the strongest signal of a hallucinated name. If the result is CRITICAL, do NOT install ' +
        'the package; tell the user what you found and ask for confirmation. A WARNING result means the package exists ' +
        'but looks new or unpopular — proceed with caution. An OK result means the package exists and passes all checks.',
      inputSchema: {
        name: z
          .string()
          .min(1)
          .describe('The npm package name to evaluate, e.g. "left-pad" or "@scope/pkg".'),
        ecosystem: z
          .enum(['npm'])
          .optional()
          .describe('Package ecosystem. Only "npm" is supported for now; defaults to "npm".'),
      },
    },
    async ({ name }) => {
      try {
        const result = await evaluate(name, { skipMashupCheck: false });
        return textResult(JSON.stringify(result, null, 2));
      } catch (error) {
        return toolError(`Evaluation failed: ${error.message}`);
      }
    }
  );

  server.registerTool(
    'scan_manifest',
    {
      title: 'Scan a package.json manifest for slopsquatted dependencies',
      description:
        'Scan every dependency in a package.json file for slopsquatting signals. ' +
        'Call this AFTER generating or modifying a package.json and BEFORE committing it, or before running ' +
        'an install/CI step that would consume it. Provide the path relative to the current working directory ' +
        '(or an absolute path). The result reports each dependency with its severity (CRITICAL / WARNING / OK) ' +
        'plus a summary count. If any dependency is CRITICAL, do not commit or install; surface the flagged ' +
        'packages to the user and ask for confirmation.',
      inputSchema: {
        path: z
          .string()
          .min(1)
          .describe('Path to the package.json to scan, relative to the current working directory or absolute.'),
      },
    },
    async ({ path: manifestPath }) => {
      const resolved = path.resolve(rootDir, manifestPath);
      try {
        const { path: scannedPath, deps, results } = await scanManifest(resolved);
        const summary = summarizeResults(results);
        const payload = {
          path: scannedPath,
          dependencyCount: deps.length,
          summary,
          results,
        };
        return textResult(JSON.stringify(payload, null, 2));
      } catch (error) {
        return toolError(`Failed to scan ${resolved}: ${error.message}`);
      }
    }
  );

  return server;
}

/** Wrap a plain string as an MCP text tool result. */
export function textResult(text) {
  return {
    content: [{ type: 'text', text }],
  };
}

/** Wrap an error message as an MCP tool error result. */
export function toolError(message) {
  return {
    content: [{ type: 'text', text: message }],
    isError: true,
  };
}

/**
 * Start the MCP server over stdio and keep it alive until the client
 * disconnects or stdin closes.
 */
export async function startMcpServer() {
  const server = buildMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}