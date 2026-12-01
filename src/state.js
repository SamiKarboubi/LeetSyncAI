// Sync state stored in the target repo, so every run knows what is already there.
//
// {
//   version: 1,
//   lastSyncTimestamp: 1733000500,          // every submission <= this is processed
//   problems: {
//     "two-sum": {
//       title: "Two Sum",
//       folder: "solutions/0001-two-sum",
//       languages: {
//         python3: {
//           seenHashes: ["ab12...", ...],     // every code hash ever processed
//           approaches: [{
//             name: "hash-map",               // "solution" = not named yet
//             path: "solutions/0001-two-sum/solution.py",
//             submissionId: "1240", timestamp: 1733000500,
//             runtimeMs: 49, memoryMb: 18.0, runtimeLabel: "49 ms", memoryLabel: "18 MB",
//             hash: "cd34...", reason: "..."
//           }]
//         }
//       }
//     }
//   }
// }

const STATE_PATH = ".leetsync/state.json";
const STATE_VERSION = 1;

function emptyState() {
  return { version: STATE_VERSION, lastSyncTimestamp: 0, problems: {} };
}

async function loadState(github) {
  const raw = await github.readFile(STATE_PATH);
  if (raw === null) return { state: emptyState(), firstRun: true };
  const state = JSON.parse(raw);
  if (state.version !== STATE_VERSION) {
    throw new Error(
      `Unsupported ${STATE_PATH} version ${state.version} (expected ${STATE_VERSION}).`,
    );
  }
  return { state, firstRun: false };
}

function serializeState(state) {
  // Sorted keys keep diffs of the state file small and stable.
  const sortKeys = (value) => {
    if (Array.isArray(value)) return value.map(sortKeys);
    if (value && typeof value === "object") {
      return Object.fromEntries(
        Object.keys(value)
          .sort()
          .map((k) => [k, sortKeys(value[k])]),
      );
    }
    return value;
  };
  return JSON.stringify(sortKeys(state), null, 2) + "\n";
}

module.exports = { STATE_PATH, loadState, serializeState };
