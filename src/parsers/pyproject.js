/**
 * Parser for pyproject.toml dependency sections.
 *
 * Handles the two dominant schemas:
 *
 *   [project.dependencies]                    (PEP 621 — strings)
 *     dependencies = [
 *       "requests>=2.31.0",
 *       "numpy==1.24.3",
 *       'importlib-metadata; python_version < "3.8"',
 *     ]
 *
 *   [tool.poetry.dependencies]                (Poetry — table)
 *     [tool.poetry.dependencies]
 *     python = "^3.11"          # ignored — not a real package
 *     requests = "^2.31.0"
 *     flask = { version = "^3.0", extras = ["async"] }
 *
 * Produces the same `{ name, versionRange, source }` shape as the other
 * parsers so scanDependencies can consume the result unchanged.
 *
 * Uses @iarna/toml for parsing (a small, dependency-free TOML parser with
 * a JSON-like interface).
 */

import toml from '@iarna/toml';
import { splitRequirementLine } from './requirements.js';

/**
 * Strip a PEP 508 environment marker ("; python_version < '3.8'") from a
 * requirement string. Markers are runtime conditions handled by pip, not
 * slopsquatting signals — the package name still needs checking.
 */
export function stripMarker(line) {
  const withoutMarker = line.split(/;\s*(?=\S)/)[0].trim();
  return withoutMarker;
}

/**
 * Parse a single PEP 508 dependency string from [project.dependencies]
 * into { name, versionRange }.
 *
 *   "requests>=2.31.0"                        -> { requests, >=2.31.0 }
 *   "numpy==1.24.3"                           -> { numpy, ==1.24.3 }
 *   "flask[async]>=3.0"                       -> { flask, >=3.0 }
 *   'importlib-metadata; python_version < "3.8"' -> { importlib-metadata, '' }
 */
export function parsePep508Dependency(raw) {
  const trimmed = String(raw).trim();
  if (!trimmed) {
    return null;
  }
  const spec = stripMarker(trimmed);
  return splitRequirementLine(spec);
}

/**
 * Extract the dependency list from a parsed pyproject.toml document.
 *
 * Supports:
 *   - [project.dependencies]  — PEP 508 strings
 *   - [tool.poetry.dependencies] — Poetry table (string values with
 *     version specifiers, or table values like
 *     { version = "^3.0", extras = ["async"] }; the special `python`
 *     key is not a package and is skipped)
 *
 * Returns an array of { name, versionRange, source }.
 */
export function extractDependencies(doc) {
  const deps = [];
  const add = (name, versionRange, source) => {
    if (!name || typeof name !== 'string') return;
    deps.push({ name, versionRange: versionRange ?? '', source });
  };

  // [project.dependencies] — array of PEP 508 strings.
  const projectDeps = doc?.project?.dependencies;
  if (Array.isArray(projectDeps)) {
    for (const raw of projectDeps) {
      const parsed = parsePep508Dependency(raw);
      if (parsed?.name) {
        add(parsed.name, parsed.versionRange, 'project.dependencies');
      }
    }
  }

  // [tool.poetry.dependencies] — table of name -> spec.
  const poetryDeps = doc?.tool?.poetry?.dependencies;
  if (poetryDeps && typeof poetryDeps === 'object' && !Array.isArray(poetryDeps)) {
    for (const [name, spec] of Object.entries(poetryDeps)) {
      if (name === 'python') {
        continue; // the Python interpreter version, not a package
      }
      if (typeof spec === 'string') {
        add(name, spec, 'tool.poetry.dependencies');
      } else if (spec && typeof spec === 'object' && !Array.isArray(spec)) {
        // Advanced spec: { version = "^3.0", extras = [...] } or a git/url
        // reference. A git/path/url dependency still has this name, so it
        // still gets checked for slopsquatting.
        add(name, typeof spec.version === 'string' ? spec.version : '', 'tool.poetry.dependencies');
      }
    }
  }

  return deps;
}

/**
 * Parse pyproject.toml content into dependency entries.
 *
 * Throws on malformed TOML (with a message naming the file) — a broken
 * manifest should fail fast, matching parsePackageJson's behavior.
 */
export function parsePyproject(content, { source = 'pyproject.toml' } = {}) {
  let doc;
  try {
    doc = toml.parse(String(content));
  } catch (error) {
    throw new Error(`Failed to parse ${source}: ${error.message}`);
  }
  return extractDependencies(doc);
}