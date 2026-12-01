<p align="center">
  <img src="images/leetsyncai.svg" alt="LeetSyncAI logo" width="250"/>
</p>

# LeetSyncAI

GitHub Action that syncs your LeetCode solutions to a GitHub repository, **one file per approach**.

Most sync tools only keep your latest accepted submission. LeetSyncAI reads **all** of your accepted submissions for a problem. Claude (Haiku by default) groups them by algorithmic approach and keeps the best version of each one.

## What it does

- **One file per approach.** Brute force, hash map, two pointers, DP… each distinct approach gets its own file (`hash-map.py`, `dp-bottom-up.cpp`, …). A problem with a single approach keeps a plain `solution.<ext>`.
- **The best version of each approach.** When several submissions use the same approach, the model picks one based on:
  1. complexity and runtime/memory (differences under ~10% are treated as noise);
  2. clarity: names, structure, no dead code or debug prints;
  3. simplicity and idiomatic style.

  If they are still equivalent, the most recent one wins.
- **No model calls when there's nothing to decide.** A single submission, or submissions with identical code (whitespace ignored), are handled without calling the API.
- **Full history on the first run, incremental after that.** The first run processes every accepted submission you ever made. Later runs only look at new ones.
- **Resumable.** It makes one commit per problem, and each commit includes the sync state. If a run fails halfway, the next run picks up where it stopped.
- **Readable repo.** Each problem folder gets a `README.md` with the problem statement and the list of approaches (runtime, memory, why that version was kept). Commits are backdated to your submission time, so your contribution graph matches your LeetCode activity.
- **Cheap.** The static part of the prompt is cached, and a full first sync of ~100 problems costs a few cents with Claude Haiku 5.5.

```
solutions/
├── 0001-two-sum/
│   ├── README.md
│   ├── brute-force.py
│   └── hash-map.py
└── 0070-climbing-stairs/
    ├── README.md
    └── solution.py
.leetsync/state.json
```

## Setup

1. **Get your LeetCode cookies.** Log in to leetcode.com and open the developer tools (F12). Go to *Application* (Firefox: *Storage*) → *Cookies* → `https://leetcode.com` and copy the values of `csrftoken` and `LEETCODE_SESSION`.

2. **Get an Anthropic API key** at [console.anthropic.com](https://console.anthropic.com/) → *API Keys*.

3. **Add three repository secrets** in your solutions repo (*Settings → Secrets and variables → Actions*):
   - `LEETCODE_CSRF_TOKEN`
   - `LEETCODE_SESSION`
   - `ANTHROPIC_API_KEY`

4. **Allow the workflow to push.** Go to *Settings → Actions → General → Workflow permissions* and select *Read and write permissions*.

5. **Add a workflow**, e.g. `.github/workflows/sync_leetcode.yml`:

   ```yaml
   name: Sync LeetCode

   on:
     workflow_dispatch:
     schedule:
       - cron: "0 21 * * *" # every day at 21:00 UTC

   permissions:
     contents: write

   concurrency:
     group: leetcode-sync
     cancel-in-progress: false

   jobs:
     sync:
       runs-on: ubuntu-latest
       steps:
         - uses: SamiKarboubi/LeetSyncAI@v1
           with:
             github-token: ${{ github.token }}
             leetcode-csrf-token: ${{ secrets.LEETCODE_CSRF_TOKEN }}
             leetcode-session: ${{ secrets.LEETCODE_SESSION }}
             anthropic-api-key: ${{ secrets.ANTHROPIC_API_KEY }}
             destination-folder: solutions
   ```

6. **Run it once by hand.** Go to *Actions → Sync LeetCode → Run workflow*. The first run syncs your whole history, so it can take a while if you have many submissions.

## Inputs

| Input | Required | Default | Description |
|---|---|---|---|
| `github-token` | yes | | Token used to push to the repository (`${{ github.token }}` works). |
| `leetcode-csrf-token` | yes | | LeetCode `csrftoken` cookie. |
| `leetcode-session` | yes | | LeetCode `LEETCODE_SESSION` cookie. |
| `anthropic-api-key` | yes | | Anthropic API key used to group submissions. |
| `model` | no | `claude-haiku-5-5` | Claude model used for the classification. |
| `effort` | no | `medium` | Model effort: `low`, `medium`, `high`, `xhigh` or `max`. |
| `destination-folder` | no | `.` | Folder of the repo where problems are written. |
| `commit-header` | no | `Sync LeetCode submission` | Prefix of the automated commit messages. |
| `dry-run` | no | `false` | Log what would be committed without pushing anything. |

## Migrating from `joshcai/leetcode-sync`

Replace the `uses:` line, add `anthropic-api-key`, and remove `filter-duplicate-secs` and `verbose`, which no longer exist. Keep the same `destination-folder` and `commit-header`.

Since there is no state file yet, the first run does a full sync. Existing `solution.<ext>` files are replaced by one file per approach when a problem has several.

## How it works

1. Fetch the accepted submissions newer than the last sync from LeetCode's GraphQL API.
2. For each problem: download the code of each submission and drop exact duplicates (keeping the most recent).
3. For each language with something new, send Claude the approaches already saved plus the new submissions (code, runtime, memory, timestamp). The response is a JSON schema-constrained list of approaches, which is validated in code; an invalid answer is sent back to the model with the errors.
4. Write the files, update the problem README and `.leetsync/state.json`, and commit.

`.leetsync/state.json` records which approaches exist and which code has already been processed. Deleting it triggers a full re-sync on the next run.

## Running locally

Create a `.env` file at the root of this repo (it is gitignored):

```
GITHUB_TOKEN=...            # fine-grained token, Contents: Read and write on the target repo
GITHUB_REPO=owner/repo
LEETCODE_CSRF_TOKEN=...
LEETCODE_SESSION=...
ANTHROPIC_API_KEY=...
DESTINATION_FOLDER=solutions
DRY_RUN=true                # set to false to actually push
```

Then:

```
npm install
npm test           # runs the sync with the .env config
npm run test:unit  # offline tests (LeetCode, GitHub and the model are mocked)
npm run package    # rebuilds dist/index.js (also done by the pre-commit hook)
```

## FAQ

**The first run failed halfway.** Run it again. It resumes from the last committed problem, and nothing already synced is redone.

**"Resource not accessible by integration".** The token can't push. Enable *Read and write permissions* (step 4) or add `permissions: contents: write` to the workflow.

**A problem was skipped.** Locked (Premium) problems are skipped. If the model call fails, the problem is retried on the next run.

**My LeetCode cookies expired.** `LEETCODE_SESSION` expires after a few weeks. Copy it again and update the secret.

## Credits

Forked from [joshcai/leetcode-sync](https://github.com/joshcai/leetcode-sync). LeetCode API access, the folder layout and backdated commits come from the original project.
