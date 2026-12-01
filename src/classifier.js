const Anthropic = require("@anthropic-ai/sdk");
const { log } = require("./utils");

// Static prefix: identical on every call so it is served from the prompt cache
// after the first request of a run (Haiku 5.5 caches prefixes >= 512 tokens).
// Never interpolate per-problem data here, or the cache breaks.
const SYSTEM_PROMPT = `You organize a developer's accepted LeetCode submissions for one problem in one programming language into distinct algorithmic approaches, and pick the best version of each approach.

## Input
A JSON object with:
- "problem": the problem slug, "language": the language.
- "existing_approaches": approaches already saved in the repository. Each has a "key" (e.g. "E1"), a "name", and "current": the version currently saved (id, timestamp, runtime_ms, memory_mb, code).
- "new_submissions": submissions not yet classified. Each has id, timestamp (unix seconds), runtime_ms, memory_mb, code. Exact duplicates are already removed, but several new submissions can still use the same approach with small differences.

## Task
1. Group every new submission into an approach. Two submissions share an approach when they use the same core algorithm and data structures with the same time/space complexity (e.g. "hash map in one pass", "two pointers", "sort + binary search", "bottom-up DP", "DFS recursion"). Renamed variables, reordered statements, small micro-optimizations, style changes or a different but equivalent library call do NOT make a different approach. A different algorithm, data structure or complexity class DOES.
2. If a new submission matches an existing approach, put it in that approach (set "existing_key"). Otherwise create a new approach ("existing_key": null).
3. For every approach you output, choose "best_id": the best version among its candidates. For an existing approach the candidates are its new submissions AND its "current" version (you may keep the current one). Judge, in this order of importance:
   a. Complexity and real performance (runtime_ms, memory_mb). LeetCode timings are noisy: differences under ~10% or a few ms are NOT meaningful.
   b. Clarity and readability: meaningful names, clear structure, no dead code, no debug prints, no commented-out code.
   c. Simplicity and idiomatic use of the language.
   d. If the candidates are still equivalent, choose the most recent one (highest timestamp).
4. Name each new approach with a short kebab-case name describing the technique (2-4 words, e.g. "hash-map", "two-pointers", "sliding-window", "dp-bottom-up", "brute-force"). Never use "solution" as a name. Two approaches must not share a name.
5. Existing approaches keep their name, except an existing approach named "solution", which has no real name yet: give it a proper descriptive name.
6. "reason": one short sentence explaining the choice of best_id (in English).

## Output rules
- Every id in "new_submissions" must appear in exactly one "submission_ids" list.
- Include an existing approach only if it received new submissions or needs a name. Omitting an existing approach keeps it unchanged.
- "best_id" must be one of that approach's "submission_ids", or the "current.id" of its existing approach.

## Example
Input:
{"problem":"two-sum","language":"python3","existing_approaches":[{"key":"E1","name":"solution","current":{"id":"100","timestamp":1700000000,"runtime_ms":1800,"memory_mb":17.1,"code":"class Solution:\\n    def twoSum(self, nums, target):\\n        for i in range(len(nums)):\\n            for j in range(i + 1, len(nums)):\\n                if nums[i] + nums[j] == target:\\n                    return [i, j]"}}],"new_submissions":[{"id":"200","timestamp":1710000000,"runtime_ms":52,"memory_mb":17.9,"code":"class Solution:\\n    def twoSum(self, nums, target):\\n        d = {}\\n        for i in range(len(nums)):\\n            x = nums[i]\\n            if target - x in d:\\n                return [d[target - x], i]\\n            d[x] = i\\n            # print(d)"},{"id":"201","timestamp":1710000500,"runtime_ms":49,"memory_mb":18.0,"code":"class Solution:\\n    def twoSum(self, nums, target):\\n        seen = {}\\n        for i, num in enumerate(nums):\\n            if target - num in seen:\\n                return [seen[target - num], i]\\n            seen[num] = i"}]}
Output:
{"approaches":[{"existing_key":"E1","name":"brute-force","submission_ids":[],"best_id":"100","reason":"Only version of the nested-loop approach; named it."},{"existing_key":null,"name":"hash-map","submission_ids":["200","201"],"best_id":"201","reason":"Same one-pass hash map and similar runtime, but 201 is cleaner (enumerate, clear names, no commented-out code)."}]}`;

const OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["approaches"],
  properties: {
    approaches: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["existing_key", "name", "submission_ids", "best_id", "reason"],
        properties: {
          existing_key: { anyOf: [{ type: "string" }, { type: "null" }] },
          name: { type: "string" },
          submission_ids: { type: "array", items: { type: "string" } },
          best_id: { type: "string" },
          reason: { type: "string" },
        },
      },
    },
  },
};

const MAX_ATTEMPTS = 3;

class ClassificationError extends Error {}

class ApproachClassifier {
  constructor({ apiKey, model, effort }) {
    // maxRetries covers 429/5xx/connection errors with SDK backoff.
    this.client = new Anthropic({ apiKey, maxRetries: 5 });
    this.model = model;
    this.effort = effort;
    this.usage = { calls: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
  }

  // existing: [{ key, name, current: { id, timestamp, runtimeMs, memoryMb, code } }]
  // submissions: [{ id, timestamp, runtimeMs, memoryMb, code }]
  // Returns the validated `approaches` array (see SYSTEM_PROMPT).
  async classify({ problem, language, existing, submissions }) {
    const payload = {
      problem,
      language,
      existing_approaches: existing.map((a) => ({
        key: a.key,
        name: a.name,
        current: toModelSubmission(a.current),
      })),
      new_submissions: submissions.map(toModelSubmission),
    };
    const messages = [{ role: "user", content: JSON.stringify(payload) }];

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const response = await this.client.messages.create({
        model: this.model,
        max_tokens: 16000,
        system: [
          { type: "text", text: SYSTEM_PROMPT, cache_control: { type: "ephemeral" } },
        ],
        output_config: {
          effort: this.effort,
          format: { type: "json_schema", schema: OUTPUT_SCHEMA },
        },
        messages,
      });
      this.trackUsage(response.usage);

      if (response.stop_reason === "refusal") {
        throw new ClassificationError(`Model declined to classify ${problem} (${language}).`);
      }
      if (response.stop_reason === "max_tokens") {
        throw new ClassificationError(`Output truncated for ${problem} (${language}).`);
      }

      const text = response.content
        .filter((b) => b.type === "text")
        .map((b) => b.text)
        .join("");
      let errors;
      let result;
      try {
        result = JSON.parse(text);
        errors = validate(result, existing, submissions);
      } catch (e) {
        errors = [`Output is not valid JSON: ${e.message}`];
      }
      if (errors.length === 0) return result.approaches;

      log(`Invalid classification for ${problem} (${language}), attempt ${attempt}: ${errors.join("; ")}`);
      // Append-only retry: keep the model's turn as-is and ask for a fix.
      messages.push({ role: "assistant", content: response.content });
      messages.push({
        role: "user",
        content: `Your output breaks these rules:\n- ${errors.join("\n- ")}\nReturn the full corrected JSON.`,
      });
    }
    throw new ClassificationError(
      `No valid classification for ${problem} (${language}) after ${MAX_ATTEMPTS} attempts.`,
    );
  }

  trackUsage(usage) {
    this.usage.calls += 1;
    this.usage.input += usage.input_tokens || 0;
    this.usage.cacheRead += usage.cache_read_input_tokens || 0;
    this.usage.cacheWrite += usage.cache_creation_input_tokens || 0;
    this.usage.output += usage.output_tokens || 0;
  }
}

function toModelSubmission(s) {
  return {
    id: s.id,
    timestamp: s.timestamp,
    runtime_ms: s.runtimeMs,
    memory_mb: s.memoryMb,
    code: s.code,
  };
}

function validate(result, existing, submissions) {
  const errors = [];
  if (!result || !Array.isArray(result.approaches)) {
    return ['Missing "approaches" array.'];
  }
  const newIds = new Set(submissions.map((s) => s.id));
  const existingByKey = new Map(existing.map((a) => [a.key, a]));
  const assigned = new Map();
  const usedKeys = new Set();
  const names = new Set();

  for (const a of result.approaches) {
    const label = a.existing_key || a.name || "?";
    const name = (a.name || "").trim().toLowerCase();
    if (!name) errors.push(`Approach ${label} has an empty name.`);
    if (a.existing_key === null && name === "solution") {
      errors.push(`New approach must not be named "solution".`);
    }
    if (name && names.has(name)) errors.push(`Name "${name}" is used twice.`);
    names.add(name);

    for (const id of a.submission_ids) {
      if (!newIds.has(id)) errors.push(`Unknown submission id ${id} in ${label}.`);
      else if (assigned.has(id)) errors.push(`Submission ${id} is assigned twice.`);
      else assigned.set(id, label);
    }

    let candidates = new Set(a.submission_ids);
    if (a.existing_key !== null) {
      const ex = existingByKey.get(a.existing_key);
      if (!ex) {
        errors.push(`Unknown existing_key ${a.existing_key}.`);
        continue;
      }
      if (usedKeys.has(a.existing_key)) errors.push(`existing_key ${a.existing_key} appears twice.`);
      usedKeys.add(a.existing_key);
      candidates.add(ex.current.id);
    } else if (a.submission_ids.length === 0) {
      errors.push(`New approach "${a.name}" has no submissions.`);
    }
    if (!candidates.has(a.best_id)) {
      errors.push(`best_id ${a.best_id} of ${label} is not one of its candidates.`);
    }
  }

  // Existing approaches not in the output keep their name, which must not clash.
  const newApproachCount = result.approaches.filter((a) => a.existing_key === null).length;
  const totalApproaches = existing.length + newApproachCount;
  for (const ex of existing) {
    if (usedKeys.has(ex.key)) continue;
    if (names.has(ex.name.toLowerCase())) {
      errors.push(`Name "${ex.name}" is already used by existing approach ${ex.key}.`);
    }
    if (ex.name === "solution" && totalApproaches > 1) {
      errors.push(`Existing approach ${ex.key} is named "solution" and there are several approaches now: include it with a descriptive name.`);
    }
  }

  for (const id of newIds) {
    if (!assigned.has(id)) errors.push(`Submission ${id} is not assigned to any approach.`);
  }
  return errors;
}

module.exports = { ApproachClassifier, ClassificationError, SYSTEM_PROMPT, validate };
