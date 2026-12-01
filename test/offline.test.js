// Offline end-to-end test: LeetCode, GitHub and the model are mocked in memory.
// Run with: npm run test:unit
const assert = require("assert");
const { GitHubRepo } = require("../src/github");
const { LeetCodeClient } = require("../src/leetcode");
const { ApproachClassifier, validate } = require("../src/classifier");
const { hashCode } = require("../src/grouping");
const action = require("../src/action");

// ---------- in-memory GitHub ----------
const repoFiles = new Map([["solutions/0001-two-sum/solution.py", "legacy\n"]]);
const commits = [];
GitHubRepo.prototype.init = async function () {
  this.paths = new Set(repoFiles.keys());
};
GitHubRepo.prototype.readFile = async function (p) {
  return repoFiles.has(p) ? repoFiles.get(p) : null;
};
GitHubRepo.prototype.commit = async function ({ writes, deletions, message }) {
  const before = JSON.stringify([...repoFiles]);
  for (const w of writes) repoFiles.set(w.path, w.content);
  for (const d of deletions) repoFiles.delete(d);
  if (JSON.stringify([...repoFiles]) === before) return false;
  this.paths = new Set(repoFiles.keys());
  commits.push(message);
  return true;
};

// ---------- fake LeetCode ----------
let leetcodeSubs = [];
const codes = {};
function sub(id, slug, title, timestamp, runtime, code, lang = "python3") {
  codes[id] = code;
  return {
    id, lang, timestamp, title, titleSlug: slug,
    runtimeMs: runtime, memoryMb: 17, runtimeLabel: `${runtime} ms`, memoryLabel: "17 MB",
  };
}
LeetCodeClient.prototype.fetchAcceptedSubmissions = async (since) =>
  leetcodeSubs.filter((s) => s.timestamp > since);
LeetCodeClient.prototype.fetchSubmissionDetails = async (id) => ({
  code: codes[id],
  questionId: { "two-sum": "0001", "add-two-numbers": "0002" }[
    leetcodeSubs.find((s) => s.id === id).titleSlug
  ],
});
LeetCodeClient.prototype.fetchQuestionContent = async () => "<p>statement</p>";

// ---------- fake model ----------
const calls = [];
let nextAnswer;
ApproachClassifier.prototype.classify = async function (input) {
  calls.push(input);
  const answer = nextAnswer(input);
  const errors = validate({ approaches: answer }, input.existing, input.submissions);
  assert.deepStrictEqual(errors, [], "fake answer must be valid");
  return answer;
};

const inputs = {
  githubToken: "x", owner: "o", repo: "r", leetcodeCSRFToken: "x", leetcodeSession: "x",
  anthropicApiKey: "x", model: "claude-haiku-5-5", effort: "medium",
  destinationFolder: "solutions", commitHeader: "[LeetCode Sync]", dryRun: false,
};

(async () => {
  // ===== Run 1: first run, full history =====
  leetcodeSubs = [
    sub("1", "two-sum", "Two Sum", 100, 1800, "brute force"),
    sub("2", "two-sum", "Two Sum", 200, 52, "hash map v1"),
    sub("3", "two-sum", "Two Sum", 250, 50, "hash map v2"),
    sub("4", "two-sum", "Two Sum", 300, 49, "hash map v2  \r\n"), // same hash as 3, newer
    sub("5", "add-two-numbers", "Add Two Numbers", 400, 3, "iterative"),
  ];
  nextAnswer = () => [
    { existing_key: null, name: "Brute Force", submission_ids: ["1"], best_id: "1", reason: "only one" },
    { existing_key: null, name: "hash-map", submission_ids: ["2", "4"], best_id: "4", reason: "cleaner" },
  ];
  await action.sync(inputs);

  assert.strictEqual(calls.length, 1, "add-two-numbers has one submission: no model call");
  assert.deepStrictEqual(calls[0].submissions.map((s) => s.id), ["1", "2", "4"], "hash duplicate 3 dropped, most recent (4) kept");
  assert.strictEqual(repoFiles.get("solutions/0001-two-sum/brute-force.py"), "brute force\n");
  assert.strictEqual(repoFiles.get("solutions/0001-two-sum/hash-map.py"), "hash map v2  \r\n\n");
  assert.ok(!repoFiles.has("solutions/0001-two-sum/solution.py"), "legacy solution.py removed");
  assert.strictEqual(repoFiles.get("solutions/0002-add-two-numbers/solution.py"), "iterative\n");
  assert.ok(repoFiles.get("solutions/0001-two-sum/README.md").includes("hash-map"));
  const state1 = JSON.parse(repoFiles.get(".leetsync/state.json"));
  assert.strictEqual(state1.lastSyncTimestamp, 400);

  // ===== Run 2: incremental, a second approach for add-two-numbers =====
  leetcodeSubs.push(sub("6", "add-two-numbers", "Add Two Numbers", 500, 2, "recursive"));
  leetcodeSubs.push(sub("7", "two-sum", "Two Sum", 600, 48, "hash map v2")); // already seen hash
  nextAnswer = (input) => {
    assert.strictEqual(input.existing[0].name, "solution");
    assert.strictEqual(input.existing[0].current.code, "iterative");
    return [
      { existing_key: "E1", name: "iterative", submission_ids: [], best_id: "5", reason: "named" },
      { existing_key: null, name: "recursion", submission_ids: ["6"], best_id: "6", reason: "new" },
    ];
  };
  const commitsBefore = commits.length;
  await action.sync(inputs);

  assert.strictEqual(calls.length, 2, "seen hash for two-sum: no model call");
  assert.strictEqual(repoFiles.get("solutions/0002-add-two-numbers/iterative.py"), "iterative\n");
  assert.strictEqual(repoFiles.get("solutions/0002-add-two-numbers/recursion.py"), "recursive\n");
  assert.ok(!repoFiles.has("solutions/0002-add-two-numbers/solution.py"), "solution.py renamed");
  const state2 = JSON.parse(repoFiles.get(".leetsync/state.json"));
  assert.strictEqual(state2.lastSyncTimestamp, 600);
  assert.ok(commits.length > commitsBefore);

  // ===== validate() catches broken outputs =====
  const existing = [{ key: "E1", name: "solution", current: { id: "5" } }];
  const subs = [{ id: "6" }, { id: "7" }];
  const errs = validate(
    { approaches: [{ existing_key: null, name: "x", submission_ids: ["6", "6"], best_id: "9", reason: "" }] },
    existing,
    subs,
  );
  assert.ok(errs.some((e) => e.includes("assigned twice")));
  assert.ok(errs.some((e) => e.includes("best_id 9")));
  assert.ok(errs.some((e) => e.includes("7 is not assigned")));
  assert.ok(errs.some((e) => e.includes('named "solution"')));

  assert.notStrictEqual(hashCode("a\r\nb  \n\n"), hashCode("a\n    b"), "indentation matters");
  assert.strictEqual(hashCode("a\r\nb  \n\n"), hashCode("a\nb"));

  console.log("\nAll offline tests passed. Commits:\n" + commits.map((c) => "  " + c).join("\n"));
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
