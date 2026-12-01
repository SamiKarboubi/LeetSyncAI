const { Octokit } = require("@octokit/rest");
const { delay, log } = require("./utils");

// Retries network failures ("fetch failed"), 5xx and rate limits. All calls
// made through it are safe to repeat: createTree/createCommit only create
// objects, and updateRef to the same sha is a no-op.
async function withRetry(label, fn, maxRetries = 5) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      const status = error.status;
      const transient = !status || status >= 500 || status === 429 || (status === 403 && /rate limit/i.test(error.message));
      if (!transient || attempt >= maxRetries) throw error;
      const wait = 2 ** attempt;
      log(`GitHub ${label} failed (${error.message}), retrying in ${wait}s...`);
      await delay(wait * 1000);
    }
  }
}

class GitHubRepo {
  constructor({ token, owner, repo }) {
    this.octokit = new Octokit({
      auth: token,
      userAgent: "LeetSyncAI GitHub Action",
    });
    this.owner = owner;
    this.repo = repo;
  }

  async init(commitHeader) {
    const { owner, repo } = this;
    const repoInfo = await withRetry("repos.get", () => this.octokit.repos.get({ owner, repo }));
    this.defaultBranch = repoInfo.data.default_branch;

    const commits = await withRetry("repos.listCommits", () => this.octokit.repos.listCommits({
      owner,
      repo,
      sha: this.defaultBranch,
      per_page: 100,
    }));
    if (commits.data.length === 0) {
      throw new Error("The repository needs at least one commit (e.g. a README).");
    }
    this.headSHA = commits.data[0].sha;
    this.treeSHA = commits.data[0].commit.tree.sha;

    // Commits are backdated to the submission time, so we can't rely on the
    // token's identity: reuse the author of a previous sync commit (or of the
    // oldest commit on the page), like the original action.
    const previousSync = commits.data.find((c) =>
      c.commit.message.startsWith(commitHeader),
    );
    const author = (previousSync || commits.data[commits.data.length - 1]).commit
      .author;
    this.commitIdentity = { name: author.name, email: author.email };

    const tree = await withRetry("git.getTree", () => this.octokit.git.getTree({
      owner,
      repo,
      tree_sha: this.treeSHA,
      recursive: "true",
    }));
    if (tree.data.truncated) {
      log("Warning: repository tree is truncated, stale-file cleanup may be incomplete.");
    }
    this.paths = new Set(
      tree.data.tree.filter((e) => e.type === "blob").map((e) => e.path),
    );
    log(`Repository ${owner}/${repo}, branch ${this.defaultBranch}, ${this.paths.size} files.`);
  }

  exists(path) {
    return this.paths.has(path);
  }

  // Reads a UTF-8 file from the default branch. Returns null if missing.
  async readFile(path) {
    if (!this.exists(path)) return null;
    const res = await withRetry("repos.getContent", () => this.octokit.repos.getContent({
      owner: this.owner,
      repo: this.repo,
      path,
      ref: this.headSHA,
    }));
    return Buffer.from(res.data.content, res.data.encoding || "base64").toString("utf8");
  }

  // Creates one commit on top of the current head with the given writes/deletions.
  // `date` (ISO string) backdates the commit so the contribution graph matches LeetCode.
  async commit({ writes, deletions, message, date }) {
    const { owner, repo } = this;
    const tree = [
      ...writes.map(({ path, content }) => ({
        path,
        mode: "100644",
        type: "blob",
        content,
      })),
      // Deleting a path that doesn't exist makes the API fail, so filter first.
      ...deletions
        .filter((path) => this.exists(path))
        .map((path) => ({ path, mode: "100644", type: "blob", sha: null })),
    ];
    if (tree.length === 0) return false;

    const treeRes = await withRetry("git.createTree", () => this.octokit.git.createTree({
      owner,
      repo,
      base_tree: this.treeSHA,
      tree,
    }));
    if (treeRes.data.sha === this.treeSHA) return false; // nothing actually changed
    const identity = { ...this.commitIdentity, date };
    const commitRes = await withRetry("git.createCommit", () => this.octokit.git.createCommit({
      owner,
      repo,
      message,
      tree: treeRes.data.sha,
      parents: [this.headSHA],
      author: identity,
      committer: identity,
    }));
    await withRetry("git.updateRef", () => this.octokit.git.updateRef({
      owner,
      repo,
      ref: `heads/${this.defaultBranch}`,
      sha: commitRes.data.sha,
    }));

    this.headSHA = commitRes.data.sha;
    this.treeSHA = treeRes.data.sha;
    for (const { path } of writes) this.paths.add(path);
    for (const path of deletions) this.paths.delete(path);
    return true;
  }
}

module.exports = { GitHubRepo };
