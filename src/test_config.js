require("dotenv").config();
// Used by `npm test` to run the sync locally instead of as a GitHub Action.
// Put the values in a .env file at the root of this repo (it is gitignored).

module.exports = {
  // Required.
  GITHUB_TOKEN: process.env.GITHUB_TOKEN,
  GITHUB_REPO: process.env.GITHUB_REPO, // '<owner>/<repo_name>'
  LEETCODE_CSRF_TOKEN: process.env.LEETCODE_CSRF_TOKEN,
  LEETCODE_SESSION: process.env.LEETCODE_SESSION,
  ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,

  // Optional.
  MODEL: process.env.MODEL ?? "claude-haiku-5-5",
  EFFORT: process.env.EFFORT ?? "medium",
  DESTINATION_FOLDER: process.env.DESTINATION_FOLDER ?? "",
  COMMIT_HEADER: process.env.COMMIT_HEADER ?? "Sync LeetCode submission",
  DRY_RUN: process.env.DRY_RUN ?? "true", // log the planned commits without pushing
};
