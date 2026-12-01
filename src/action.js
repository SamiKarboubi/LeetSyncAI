const path = require("path").posix;
const Anthropic = require("@anthropic-ai/sdk");
const { LeetCodeClient } = require("./leetcode");
const { GitHubRepo } = require("./github");
const { loadState, serializeState, STATE_PATH } = require("./state");
const { hashCode, groupNewSubmissions } = require("./grouping");
const { ApproachClassifier, ClassificationError } = require("./classifier");
const {
  DEFAULT_APPROACH_NAME,
  log,
  normalizeName,
  toApproachSlug,
  extensionFor,
} = require("./utils");

// Errors that will fail every call: stop the run instead of skipping problems.
const FATAL_API_ERRORS = [
  Anthropic.AuthenticationError,
  Anthropic.PermissionDeniedError,
  Anthropic.NotFoundError,
];

async function sync(inputs) {
  const {
    githubToken,
    owner,
    repo,
    leetcodeCSRFToken,
    leetcodeSession,
    anthropicApiKey,
    model,
    effort,
    destinationFolder,
    commitHeader,
    dryRun,
  } = inputs;

  const github = new GitHubRepo({ token: githubToken, owner, repo });
  await github.init(commitHeader);
  const leetcode = new LeetCodeClient({
    session: leetcodeSession,
    csrfToken: leetcodeCSRFToken,
  });
  const classifier = new ApproachClassifier({
    apiKey: anthropicApiKey,
    model,
    effort,
  });

  const { state, firstRun } = await loadState(github);
  log(
    firstRun
      ? "No state file found: full sync of the whole submission history."
      : `Incremental sync since ${new Date(state.lastSyncTimestamp * 1000).toISOString()}.`,
  );

  const submissions = await leetcode.fetchAcceptedSubmissions(state.lastSyncTimestamp);
  if (submissions.length === 0) {
    log("Nothing to sync.");
    return;
  }
  const maxTimestamp = Math.max(...submissions.map((s) => s.timestamp));

  // Process problems in order of their oldest new submission, so that
  // lastSyncTimestamp can safely advance after every commit.
  const bySlug = new Map();
  for (const s of submissions) {
    if (!bySlug.has(s.titleSlug)) bySlug.set(s.titleSlug, []);
    bySlug.get(s.titleSlug).push(s);
  }
  const problems = [...bySlug.entries()]
    .map(([slug, subs]) => ({
      slug,
      subs,
      minTimestamp: Math.min(...subs.map((s) => s.timestamp)),
      maxTimestamp: Math.max(...subs.map((s) => s.timestamp)),
    }))
    .sort((a, b) => a.minTimestamp - b.minTimestamp);

  log(`${submissions.length} accepted submissions across ${problems.length} problems.`);

  let failedMinTimestamp = Infinity;
  const ctx = { github, leetcode, classifier, state, destinationFolder, firstRun };

  for (let i = 0; i < problems.length; i++) {
    const problem = problems[i];
    let change;
    try {
      change = await syncProblem(ctx, problem);
    } catch (error) {
      if (FATAL_API_ERRORS.some((E) => error instanceof E)) throw error;
      log(`Skipping ${problem.slug}: ${error.message}`);
      failedMinTimestamp = Math.min(failedMinTimestamp, problem.minTimestamp);
      continue;
    }

    // Everything older than the next unprocessed problem (or a failed one) is done.
    const nextMin = i + 1 < problems.length ? problems[i + 1].minTimestamp : Infinity;
    const safeUntil = Math.min(nextMin, failedMinTimestamp);
    state.lastSyncTimestamp =
      safeUntil === Infinity ? maxTimestamp : Math.max(state.lastSyncTimestamp, safeUntil - 1);

    if (!change) continue;
    const message = `${commitHeader} - ${change.title} - ${change.summary}`;
    if (dryRun) {
      log(`[dry-run] ${message}`);
      for (const w of change.writes) log(`[dry-run]   write  ${w.path}`);
      for (const d of change.deletions) log(`[dry-run]   delete ${d}`);
      continue;
    }
    await github.commit({
      writes: [...change.writes, { path: STATE_PATH, content: serializeState(state) }],
      deletions: change.deletions,
      message,
      date: new Date(problem.maxTimestamp * 1000).toISOString(),
    });
    log(`Committed: ${message}`);
  }

  // Persist the final timestamp if the last problems produced no commit
  // (no-op when the state file is already up to date).
  if (!dryRun) {
    await github.commit({
      writes: [{ path: STATE_PATH, content: serializeState(state) }],
      deletions: [],
      message: `${commitHeader} - update sync state`,
      date: new Date().toISOString(),
    });
  }

  const u = classifier.usage;
  log(
    `Done. Model calls: ${u.calls}, input tokens: ${u.input} (+${u.cacheRead} cache read, ${u.cacheWrite} cache write), output tokens: ${u.output}.`,
  );
  if (failedMinTimestamp !== Infinity) {
    log("Some problems were skipped; they will be retried on the next run.");
  }
}

// Syncs every language of one problem. Returns the files to write/delete,
// or null when nothing changed.
async function syncProblem(ctx, problem) {
  const { github, leetcode, state, destinationFolder } = ctx;

  // Fetch code for each new submission (one LeetCode request each).
  const detailed = [];
  let questionId = null;
  for (const s of problem.subs) {
    const details = await leetcode.fetchSubmissionDetails(s.id);
    if (!details) {
      log(`Skipping locked submission ${s.id} (${problem.slug}).`);
      continue;
    }
    questionId = questionId || details.questionId;
    detailed.push({ ...s, code: details.code, hash: hashCode(details.code) });
  }
  if (detailed.length === 0) return null;

  const title = detailed[0].title;
  const problemState = (state.problems[problem.slug] ||= {
    title,
    folder: path.join(
      destinationFolder || "",
      questionId ? `${questionId}-${normalizeName(title)}` : normalizeName(title),
    ),
    languages: {},
  });
  const folder = problemState.folder;

  const groups = groupNewSubmissions(detailed, state).get(problem.slug) || new Map();
  const writes = [];
  const deletions = [];
  const summaries = [];

  for (const [lang, newSubs] of groups) {
    const langState = (problemState.languages[lang] ||= { seenHashes: [], approaches: [] });
    const ext = extensionFor(lang);
    const isNewGroup = langState.approaches.length === 0;

    // Load the code currently saved for each existing approach.
    const existing = [];
    const codeById = new Map(newSubs.map((s) => [s.id, s.code]));
    for (const approach of langState.approaches) {
      const code = await github.readFile(approach.path);
      if (code === null) {
        log(`${approach.path} was removed from the repo, forgetting that approach.`);
        continue;
      }
      codeById.set(approach.submissionId, code.replace(/\n$/, ""));
      existing.push({
        key: `E${existing.length + 1}`,
        name: approach.name,
        state: approach,
        current: {
          id: approach.submissionId,
          timestamp: approach.timestamp,
          runtimeMs: approach.runtimeMs,
          memoryMb: approach.memoryMb,
          code: code.replace(/\n$/, ""),
        },
      });
    }

    // Decide the approaches. No model call for a single submission.
    let decided;
    if (existing.length === 0 && newSubs.length === 1) {
      decided = [{ name: DEFAULT_APPROACH_NAME, best: newSubs[0], previous: null, reason: "Only submission." }];
    } else {
      const result = await ctx.classifier.classify({
        problem: problem.slug,
        language: lang,
        existing,
        submissions: newSubs,
      });
      decided = applyClassification(result, existing, newSubs);
    }

    // File names: "solution.<ext>" for a single approach, "<name>.<ext>" otherwise.
    ensureUniqueNames(decided);
    const single = decided.length === 1;
    const newApproaches = decided.map((d) => {
      const filePath = path.join(folder, `${single ? DEFAULT_APPROACH_NAME : d.name}.${ext}`);
      const changed = !d.previous || d.previous.path !== filePath || d.previous.submissionId !== d.best.id;
      if (changed) {
        writes.push({ path: filePath, content: `${codeById.get(d.best.id)}\n` });
        const verb = !d.previous ? "added" : d.previous.submissionId === d.best.id ? "renamed" : "updated";
        summaries.push(`${lang}: ${verb} ${d.name}`);
      }
      return {
        name: d.name,
        path: filePath,
        submissionId: d.best.id,
        timestamp: d.best.timestamp,
        runtimeMs: d.best.runtimeMs,
        memoryMb: d.best.memoryMb,
        runtimeLabel: d.best.runtimeLabel ?? d.previous?.runtimeLabel ?? null,
        memoryLabel: d.best.memoryLabel ?? d.previous?.memoryLabel ?? null,
        hash: d.best.hash ?? d.previous?.hash ?? null,
        reason: d.reason,
      };
    });

    // Remove files that no longer correspond to an approach (renames, and the
    // legacy "solution.<ext>" left by the original action on the first sync).
    const keep = new Set(newApproaches.map((a) => a.path));
    const stale = langState.approaches.map((a) => a.path);
    if (isNewGroup) stale.push(path.join(folder, `${DEFAULT_APPROACH_NAME}.${ext}`));
    for (const p of new Set(stale)) if (!keep.has(p)) deletions.push(p);

    langState.approaches = newApproaches;
    langState.seenHashes = [...new Set([...langState.seenHashes, ...newSubs.map((s) => s.hash)])];
  }

  if (writes.length === 0 && deletions.length === 0) return null;

  const readmePath = path.join(folder, "README.md");
  const content = await leetcode.fetchQuestionContent(problem.slug);
  writes.push({ path: readmePath, content: renderReadme(problem.slug, problemState, content) });

  return { title, summary: summaries.join(", ") || "reorganized files", writes, deletions };
}

// Turns the model output into [{ name, best, previous, reason }] covering
// every approach of the group (including untouched existing ones).
function applyClassification(result, existing, newSubs) {
  const subById = new Map(newSubs.map((s) => [s.id, s]));
  const byKey = new Map(result.filter((a) => a.existing_key).map((a) => [a.existing_key, a]));
  const decided = [];

  for (const ex of existing) {
    const out = byKey.get(ex.key);
    const keepCurrent = !out || out.best_id === ex.current.id;
    decided.push({
      // Named approaches keep their name so file paths stay stable.
      name: ex.name === DEFAULT_APPROACH_NAME && out ? toApproachSlug(out.name) : ex.name,
      best: keepCurrent ? { ...ex.current, ...pickLabels(ex.state) } : subById.get(out.best_id),
      previous: ex.state,
      reason: out ? out.reason : ex.state.reason,
    });
  }
  for (const out of result.filter((a) => !a.existing_key)) {
    decided.push({
      name: toApproachSlug(out.name),
      best: subById.get(out.best_id),
      previous: null,
      reason: out.reason,
    });
  }
  return decided;
}

function pickLabels(approachState) {
  return {
    runtimeLabel: approachState.runtimeLabel,
    memoryLabel: approachState.memoryLabel,
    hash: approachState.hash,
  };
}

function ensureUniqueNames(decided) {
  const used = new Set();
  for (const d of decided) {
    let name = d.name === DEFAULT_APPROACH_NAME && decided.length > 1 ? "approach" : d.name;
    let candidate = name;
    for (let n = 2; used.has(candidate) || candidate === "readme"; n++) candidate = `${name}-${n}`;
    d.name = candidate;
    used.add(candidate);
  }
}

function renderReadme(slug, problemState, questionContent) {
  const lines = [
    `<h2><a href="https://leetcode.com/problems/${slug}/">${problemState.title}</a></h2>`,
    "",
    questionContent ?? "Unable to fetch the problem statement.",
    "",
    "## Approaches",
    "",
  ];
  for (const [lang, langState] of Object.entries(problemState.languages).sort()) {
    for (const a of langState.approaches) {
      const perf = [a.runtimeLabel, a.memoryLabel].filter(Boolean).join(", ");
      const file = path.basename(a.path);
      lines.push(`- **${a.name}** (${lang}) - [${file}](${file})${perf ? ` - ${perf}` : ""}${a.reason ? ` - ${a.reason}` : ""}`);
    }
  }
  return lines.join("\n") + "\n";
}

module.exports = { log, sync, applyClassification, ensureUniqueNames };
