#!/usr/bin/env node
/**
 * slopsquat-guard MCP server entry point.
 *
 * Exposes the slopsquatting checks to coding agents (Cline, Claude Code,
 * etc.) as MCP tools, so the agent can evaluate a package name or scan a
 * package.json inside its own tool-use loop before running an install or
 * committing generated manifests.
 *
 * Register in an MCP client config as:
 *
 *   {
 *     "mcpServers": {
 *       "slopsquat-guard": {
 *         "command": "npx",
 *         "args": ["slopsquat-guard-mcp"]
 *       }
 *     }
 *   }
 */

import { startMcpServer } from '../mcp/server.js';

try {
  await startMcpServer();
} catch (error) {
  console.error(`slopsquat-guard-mcp: failed to start MCP server: ${error.message}`);
  process.exit(1);
}