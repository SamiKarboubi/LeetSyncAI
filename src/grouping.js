const crypto = require("crypto");

// Formatting-only differences (line endings, trailing spaces, blank lines)
// must not create a "different" submission. Indentation is kept: in Python it
// changes the meaning of the code.
function normalizeCode(code) {
  return code
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/\s+$/, ""))
    .filter((line) => line.length > 0)
    .join("\n");
}

function hashCode(code) {
  return crypto.createHash("sha256").update(normalizeCode(code)).digest("hex");
}

// Groups submissions (with `code` and `hash`) by problem slug, then language.
// Within a group, identical hashes keep only the most recent submission, and
// hashes already processed in a previous run are dropped.
//
// Returns Map<titleSlug, Map<lang, submission[]>> with submissions oldest first.
function groupNewSubmissions(submissions, state) {
  const groups = new Map();

  for (const s of submissions) {
    if (!groups.has(s.titleSlug)) groups.set(s.titleSlug, new Map());
    const byLang = groups.get(s.titleSlug);
    if (!byLang.has(s.lang)) byLang.set(s.lang, new Map());
    const byHash = byLang.get(s.lang);

    const seen = state.problems[s.titleSlug]?.languages?.[s.lang]?.seenHashes;
    if (seen && seen.includes(s.hash)) continue;

    const current = byHash.get(s.hash);
    if (!current || s.timestamp > current.timestamp) byHash.set(s.hash, s);
  }

  const result = new Map();
  for (const [slug, byLang] of groups) {
    const langs = new Map();
    for (const [lang, byHash] of byLang) {
      if (byHash.size === 0) continue;
      langs.set(
        lang,
        [...byHash.values()].sort((a, b) => a.timestamp - b.timestamp),
      );
    }
    if (langs.size > 0) result.set(slug, langs);
  }
  return result;
}

module.exports = { normalizeCode, hashCode, groupNewSubmissions };
