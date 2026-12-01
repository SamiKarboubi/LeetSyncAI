const action = require("./src/action");
const core = require("@actions/core");
const { context } = require("@actions/github");

const TEST_MODE = process.argv.includes("test");
const EFFORTS = ["low", "medium", "high", "xhigh", "max"];

function readInputs() {
  if (TEST_MODE) {
    const config = require("./src/test_config");
    const required = ["GITHUB_TOKEN", "GITHUB_REPO", "LEETCODE_CSRF_TOKEN", "LEETCODE_SESSION", "ANTHROPIC_API_KEY"];
    const missing = required.filter((k) => !config[k]);
    if (missing.length) {
      throw new Error(`Missing configuration for local test (.env): ${missing.join(", ")}`);
    }
    const [owner, repo] = config.GITHUB_REPO.split("/");
    return {
      githubToken: config.GITHUB_TOKEN,
      owner,
      repo,
      leetcodeCSRFToken: config.LEETCODE_CSRF_TOKEN,
      leetcodeSession: config.LEETCODE_SESSION,
      anthropicApiKey: config.ANTHROPIC_API_KEY,
      model: config.MODEL,
      effort: config.EFFORT,
      destinationFolder: config.DESTINATION_FOLDER,
      commitHeader: config.COMMIT_HEADER,
      dryRun: String(config.DRY_RUN) === "true",
    };
  }
  return {
    githubToken: core.getInput("github-token", { required: true }),
    owner: context.repo.owner,
    repo: context.repo.repo,
    leetcodeCSRFToken: core.getInput("leetcode-csrf-token", { required: true }),
    leetcodeSession: core.getInput("leetcode-session", { required: true }),
    anthropicApiKey: core.getInput("anthropic-api-key", { required: true }),
    model: core.getInput("model"),
    effort: core.getInput("effort"),
    destinationFolder: core.getInput("destination-folder"),
    commitHeader: core.getInput("commit-header"),
    dryRun: core.getInput("dry-run") === "true",
  };
}

async function main() {
  const inputs = readInputs();
  inputs.model = inputs.model || "claude-haiku-5-5";
  inputs.effort = inputs.effort || "medium";
  inputs.commitHeader = inputs.commitHeader || "Sync LeetCode submission";
  inputs.destinationFolder = (inputs.destinationFolder || "").replace(/^\.\/?$/, "").replace(/\/+$/, "");
  if (!EFFORTS.includes(inputs.effort)) {
    throw new Error(`Invalid effort "${inputs.effort}", expected one of: ${EFFORTS.join(", ")}`);
  }
  if (!TEST_MODE) core.setSecret(inputs.anthropicApiKey);
  await action.sync(inputs);
}

main().catch((error) => {
  action.log(error.stack || String(error));
  if (!TEST_MODE) {
    core.setFailed(error.message || String(error));
  } else {
    process.exitCode = 1;
  }
});
