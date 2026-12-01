const LANG_TO_EXTENSION = {
  bash: "sh",
  c: "c",
  cpp: "cpp",
  csharp: "cs",
  dart: "dart",
  elixir: "ex",
  erlang: "erl",
  golang: "go",
  java: "java",
  javascript: "js",
  kotlin: "kt",
  mssql: "sql",
  mysql: "sql",
  oraclesql: "sql",
  php: "php",
  python: "py",
  python3: "py",
  pythondata: "py",
  postgresql: "sql",
  racket: "rkt",
  ruby: "rb",
  rust: "rs",
  scala: "scala",
  swift: "swift",
  typescript: "ts",
};

// Name used for the file when a problem has a single approach in a language.
const DEFAULT_APPROACH_NAME = "solution";

const delay = (ms) => new Promise((res) => setTimeout(res, ms));

function log(message) {
  console.log(`[${new Date().toUTCString()}] ${message}`);
}

function pad(n) {
  if (n.length > 4) {
    return n;
  }
  const s = "000" + n;
  return s.substring(s.length - 4);
}

function normalizeName(problemName) {
  return problemName
    .toLowerCase()
    .replace(/\s/g, "-")
    .replace(/[^a-zA-Z0-9_-]/gi, "");
}

// Turns a model-provided approach name into a safe kebab-case file stem.
function toApproachSlug(name) {
  const slug = String(name || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return slug || "approach";
}

// "52 ms" -> 52, "17.9 MB" -> 17.9, "N/A" -> null
function parseMetric(value) {
  if (value === null || value === undefined) return null;
  const match = String(value).match(/-?\d+(\.\d+)?/);
  return match ? Number(match[0]) : null;
}

function extensionFor(lang) {
  const ext = LANG_TO_EXTENSION[lang];
  if (!ext) {
    throw new Error(`Language ${lang} does not have a registered extension.`);
  }
  return ext;
}

module.exports = {
  LANG_TO_EXTENSION,
  DEFAULT_APPROACH_NAME,
  delay,
  log,
  pad,
  normalizeName,
  toApproachSlug,
  parseMetric,
  extensionFor,
};
