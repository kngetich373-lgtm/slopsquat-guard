/**
 * Parser for pip requirements.txt files.
 *
 * Produces the same `{ name, versionRange, source }` shape the scanner
 * already uses for package.json dependencies, so scanDependencies can
 * consume either without special-casing.
 *
 * Supported line forms:
 *   requests                       plain name (no version)
 *   requests==2.31.0               pinned
 *   requests>=2.31                 lower bound
 *   requests~=2.31                 compatible-release
 *   requests[security]==2.31.0     extras — stripped from the name
 *   -r other.txt                   (skipped; recursive requires are
 *                                  resolved by pip itself, not scanned)
 *
 * Blank lines and `#` comments are ignored.
 */

/**
 * Split a requirement line into a bare name and the remainder.
 *
 * Handles:
 *   "requests"                      -> ["requests", ""]
 *   "requests==2.31.0"              -> ["requests", "==2.31.0"]
 *   "requests[security]==2.31.0"    -> ["requests", "==2.31.0"]  (extras stripped)
 *   "flask[async]==3.0"             -> ["flask", "==3.0"]
 */
export function splitRequirementLine(line) {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith('#')) {
    return null;
  }

  // Strip inline comments ("requests==2.31.0  # pinned for prod").
  const noInlineComment = trimmed.split(/\s+#/)[0].trim();
  if (!noInlineComment) {
    return null;
  }

  // Drop recursive includes / editable installs / options — pip handles
  // these; the guard only scans named requirements.
  if (noInlineComment.startsWith('-')) {
    return null;
  }

  // Separator index: the first character of the version specifier. A name
  // may legally contain dots, hyphens, underscores, and (scoped) slashes,
  // but never a version operator character, so scanning for `==`, `>=`,
  // `~=`, `<=`, `!=`, `===`, or a bare `@` (URL/direct ref) is safe.
  const specMatch = noInlineComment.match(/[<>=!~]|@/);
  const namePart = specMatch ? noInlineComment.slice(0, specMatch.index) : noInlineComment;
  const versionSpec = specMatch ? noInlineComment.slice(specMatch.index) : '';

  // Strip extras: "package[extra]" -> "package".
  const bareName = namePart.replace(/\[[^\]]*\]/g, '').trim();

  if (!bareName) {
    return null;
  }

  return { name: bareName, versionRange: versionSpec.trim() };
}

/**
 * Parse requirements.txt content into dependency entries.
 *
 *   { name, versionRange, source: 'requirements' }
 *
 * Throws on lines that look like requirements but have no parseable name
 * (e.g. a stray `==2.0` with no name) — malformed files should fail fast
 * rather than silently produce a partial scan.
 */
export function parseRequirements(content, { source = 'requirements' } = {}) {
  const deps = [];
  const lines = String(content).split(/\r?\n/);

  for (const rawLine of lines) {
    const parsed = splitRequirementLine(rawLine);
    if (!parsed) {
      continue;
    }
    const name = parsed.name;
    if (!name) {
      throw new Error(
        `Failed to parse requirements line: "${rawLine.trim()}" — no package name found.`
      );
    }
    deps.push({
      name,
      versionRange: parsed.versionRange,
      source,
    });
  }

  return deps;
}