const axios = require("axios");
const { delay, log, pad, parseMetric } = require("./utils");

const BASE_URL = "https://leetcode.com";
const GRAPHQL_URL = `${BASE_URL}/graphql/`;
const PAGE_SIZE = 20;

function graphqlHeaders(session, csrfToken) {
  return {
    "content-type": "application/json",
    origin: BASE_URL,
    referer: BASE_URL,
    cookie: `csrftoken=${csrfToken}; LEETCODE_SESSION=${session};`,
    "x-csrftoken": csrfToken,
  };
}

class LeetCodeClient {
  constructor({ session, csrfToken }) {
    this.headers = graphqlHeaders(session, csrfToken);
  }

  // Posts a GraphQL query with exponential backoff (1s, 3s, 9s, ...).
  // 403 means the problem is locked (no Premium): returns null instead of throwing.
  async query(query, variables, { maxRetries = 5 } = {}) {
    for (let attempt = 0; ; attempt++) {
      try {
        const response = await axios.post(
          GRAPHQL_URL,
          JSON.stringify({ query, variables }),
          { headers: this.headers },
        );
        if (response.data?.errors?.length) {
          throw new Error(
            `LeetCode GraphQL error: ${JSON.stringify(response.data.errors)}`,
          );
        }
        return response.data.data;
      } catch (error) {
        if (error.response && error.response.status === 403) {
          return null;
        }
        if (attempt >= maxRetries) {
          throw error;
        }
        const wait = 3 ** attempt;
        log(`LeetCode request failed (${error.message}), retrying in ${wait}s...`);
        await delay(wait * 1000);
      }
    }
  }

  // Returns every Accepted submission strictly newer than `sinceTimestamp`,
  // newest first (LeetCode's order).
  async fetchAcceptedSubmissions(sinceTimestamp) {
    const accepted = [];
    let offset = 0;
    let hasNext = true;
    let first = true;

    while (hasNext) {
      if (!first) await delay(1000); // LeetCode rate-limits this endpoint
      log(`Fetching submissions from LeetCode, offset ${offset}`);
      // First request fails fast so misconfigured tokens surface immediately.
      const data = await this.query(
        `query ($offset: Int!, $limit: Int!) {
          submissionList(offset: $offset, limit: $limit) {
            hasNext
            submissions { id lang timestamp statusDisplay runtime memory title titleSlug }
          }
        }`,
        { offset, limit: PAGE_SIZE },
        { maxRetries: first ? 0 : 5 },
      );
      first = false;
      if (!data || !data.submissionList) {
        throw new Error(
          "Could not fetch the submission list. Check leetcode-session and leetcode-csrf-token.",
        );
      }

      const list = data.submissionList;
      let reachedOld = false;
      for (const s of list.submissions) {
        const timestamp = Number(s.timestamp);
        if (timestamp <= sinceTimestamp) {
          reachedOld = true;
          break;
        }
        if (s.statusDisplay !== "Accepted") continue;
        accepted.push({
          id: String(s.id),
          lang: s.lang,
          timestamp,
          title: s.title,
          titleSlug: s.titleSlug,
          runtimeMs: parseMetric(s.runtime),
          memoryMb: parseMetric(s.memory),
          runtimeLabel: s.runtime,
          memoryLabel: s.memory,
        });
      }
      if (reachedOld) break;
      hasNext = list.hasNext;
      offset += PAGE_SIZE;
    }

    log(`Found ${accepted.length} new accepted submissions.`);
    return accepted;
  }

  // Code + percentiles + question id. Returns null for locked problems.
  async fetchSubmissionDetails(submissionId) {
    const data = await this.query(
      `query submissionDetails($submissionId: Int!) {
        submissionDetails(submissionId: $submissionId) {
          runtimePercentile
          memoryPercentile
          code
          question { questionId }
        }
      }`,
      { submissionId: Number(submissionId) },
    );
    const details = data?.submissionDetails;
    if (!details) return null;
    return {
      code: details.code,
      runtimePercentile: details.runtimePercentile ?? null,
      memoryPercentile: details.memoryPercentile ?? null,
      questionId: details.question?.questionId
        ? pad(String(details.question.questionId))
        : null,
    };
  }

  // HTML statement of the problem. Returns null for locked problems.
  async fetchQuestionContent(titleSlug) {
    const data = await this.query(
      `query getQuestionDetail($titleSlug: String!) {
        question(titleSlug: $titleSlug) { content }
      }`,
      { titleSlug },
    );
    return data?.question?.content ?? null;
  }
}

module.exports = { LeetCodeClient };
