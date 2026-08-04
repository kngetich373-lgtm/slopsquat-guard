# slopsquat-guard

[![npm version](https://img.shields.io/npm/v/slopsquat-guard.svg)](https://www.npmjs.com/package/slopsquat-guard)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

Defend your project against **slopsquatting** — malicious npm and PyPI packages registered under plausible package names commonly hallucinated by AI coding agents.

AI coding assistants frequently hallucinate non-existent package names when writing code or setting up project manifests. Attackers register these hallucinated names on registries (npm/PyPI) to execute supply chain attacks when developers or automated agents blindly run `npm install` or `pip install`. `slopsquat-guard` scans package manifests, guards shell installations, and integrates with MCP-compatible agent platforms to catch and block unverified packages before they run code on your system.

---

## Real Example

Scan a manifest file (`package.json`, `requirements.txt`, or `pyproject.toml`) for non-existent or suspicious dependencies:

```console
$ slopsquat-guard scan examples/package.json

slopsquat-guard scan results:

OK  express
    • Package exists and passes all suspicion heuristics.

OK  left-pad
    • Package exists and passes all suspicion heuristics.

CRITICAL  imaginary-http-framework
    • Package "imaginary-http-framework" does not exist on the npm registry. This is the core slopsquatting signal: an AI agent may have hallucinated this name, and an attacker may have already registered it (or could) to catch this exact install.

WARNING  react-codeshift
    • Near-zero weekly downloads (1). Legitimate packages usually attract some installs quickly; attackers' fresh registrations do not.
    • Name looks like a mashup of popular real packages: segment "react" echoes popular package "react"; segment "codeshift" echoes popular package "codeshift". AI agents frequently mash names together when hallucinating.

Summary: 4 total, 1 critical, 1 warning, 2 ok
Install blocked: 1 package(s) could not be verified against the npm registry. Do not install until you confirm the package names.
```

Verify a single package name on demand:

```console
$ slopsquat-guard check imaginary-http-framework

slopsquat-guard scan results:

CRITICAL  imaginary-http-framework
    • Package "imaginary-http-framework" does not exist on the npm registry. This is the core slopsquatting signal: an AI agent may have hallucinated this name, and an attacker may have already registered it (or could) to catch this exact install.

Summary: 1 total, 1 critical, 0 warning, 0 ok
Install blocked: 1 package(s) could not be verified against the npm registry. Do not install until you confirm the package names.
```

---

## Quickstart

Run directly using `npx` without installing:

```bash
# Scan a manifest file
npx slopsquat-guard scan package.json

# Intercept safe npm installs
npx slopsquat-guard install express imaginary-http-framework

# Check a single package name
npx slopsquat-guard check <package-name>
```

Or install globally via `npm`:

```bash
npm install -g slopsquat-guard
```

---

## Features

- **Manifest Scanning**: Audits `package.json`, `requirements.txt`, and `pyproject.toml` files for non-existent or suspicious packages.
- **Safe Installation Guard**: Wraps `npm`, `pnpm`, `yarn`, `pip`, and `uv` to block installations of flagged packages before package manager execution.
- **AI Agent MCP Server**: Includes a native Model Context Protocol (MCP) server providing `check_package` and `scan_manifest` tools for AI agents.
- **Git Pre-commit Hook**: Automatically blocks commits that contain unverified dependencies in project manifests.
- **Multi-Ecosystem Heuristics**: Detects hallucinated name mashups, zero-download packages, and recently registered squat targets across both npm and PyPI registries.

---

## How It Works

`slopsquat-guard` analyzes package safety using multi-tier heuristics:

1. **Existence Gate**: Queries public registry APIs (npm registry and PyPI JSON API) to verify if the package exists. Missing packages return **`CRITICAL`** because non-existent packages are primary targets for slopsquatting.
2. **Download & Age Metrics**: Checks weekly download counts and release ages. Packages with near-zero downloads or recent registrations trigger **`WARNING`**.
3. **Mashup Pattern Detection**: Evaluates multi-segment names against indexes of top-1000 popular ecosystem packages. Hallucinated mashups (such as combining two distinct popular library names) trigger **`WARNING`**.
4. **Agent & Workflow Guardrails**: Intercepts actions at shell runtime (`slopsquat-guard install`), pre-commit runtime (`slopsquat-guard hook install`), or agent tool invocation (`slopsquat-guard-mcp`).

---

## Usage & Configuration

### Git Pre-Commit Hook

Install the pre-commit hook in your git repo:

```bash
npx slopsquat-guard hook install
```

### Model Context Protocol (MCP) Integration

Add `slopsquat-guard-mcp` to your MCP configuration (e.g. `cline_mcp_settings.json` or Cursor config):

```json
{
  "mcpServers": {
    "slopsquat-guard": {
      "command": "npx",
      "args": ["-y", "slopsquat-guard-mcp"]
    }
  }
}
```

---

## Contributing & License

Contributions are welcome! Please feel free to submit issues or pull requests.

This project is licensed under the [MIT License](LICENSE).