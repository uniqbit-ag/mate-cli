import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import {
  UPDATE_POLICY_ENV,
  enforceUpdateIfRequired,
  getCurrentVersion,
  getUpdatePolicy,
  isPinnedDeployment,
  resetUpdatePolicyReport,
  scheduleBackgroundCheck,
  showUpdateBannerIfAvailable,
  updateCheckerDeps,
} from "./update-checker";
import { publicNpmDeps } from "./public-npm";
import { getActiveDistribution, setActiveDistribution } from "../distribution";
import { AGENT_RUNTIMES } from "../runtime/agent-runtimes";

const YEAR_AGO = new Date(Date.now() - 365 * 24 * 60 * 60 * 1000).toISOString();

let originalPolicy: string | undefined;
let originalStderrWrite: typeof process.stderr.write;
let stderrChunks: string[];
let registryLookups: number;
/** Assigned, not spied, so `mock.restore()` would leave the fake registry in place for later files. */
const originalExecFile = publicNpmDeps.execFile;
const originalNow = updateCheckerDeps.now;
const originalToIsoString = updateCheckerDeps.toIsoString;

/** Absent, stale, and newer-version caches — the three states the policy must ignore. */
const CACHES = {
  absent: { lastChecked: "", latestVersion: null as string | null },
  stale: { lastChecked: YEAR_AGO, latestVersion: getCurrentVersion() },
  newer: { lastChecked: YEAR_AGO, latestVersion: "999.0.0" },
};

function createStore(state: { lastChecked: string; latestVersion: string | null }) {
  return { load: mock(async () => state), save: mock(async () => {}) };
}

function createNotices() {
  return { load: mock(async () => ({ lastShown: "" })), save: mock(async () => {}) };
}

function enforcingDistribution(): () => void {
  const previous = getActiveDistribution();
  setActiveDistribution({
    ...previous,
    config: { ...previous.config, update: { enforce: true } },
  });
  return () => setActiveDistribution(previous);
}

let originalArgv1: string | undefined;
const originalStderrIsTTY = process.stderr.isTTY;
const AGENT_VARIABLES = [
  "CLAUDECODE",
  "OPENCODE",
  ...AGENT_RUNTIMES.flatMap((entry) => entry.markers.map((marker) => marker.variable)),
];
let savedAgentEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  // A source run (argv[1] ends in .ts) skips the update gate; pin a packaged entry so the gate is exercised.
  originalArgv1 = process.argv[1];
  process.argv[1] = "/usr/lib/node_modules/@uniqbit/mate/dist/cli.mjs";
  originalPolicy = process.env[UPDATE_POLICY_ENV];
  stderrChunks = [];
  registryLookups = 0;
  originalStderrWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderrChunks.push(chunk.toString());
    return true;
  }) as typeof process.stderr.write;
  publicNpmDeps.execFile = mock(async () => {
    registryLookups++;
    return { stdout: "999.0.0\n", stderr: "" };
  });
  updateCheckerDeps.now = () => Date.now();
  updateCheckerDeps.toIsoString = () => new Date().toISOString();
  resetUpdatePolicyReport();
  // A due banner needs a person's terminal.
  process.stderr.isTTY = true;
  savedAgentEnv = Object.fromEntries(AGENT_VARIABLES.map((name) => [name, process.env[name]]));
  for (const name of AGENT_VARIABLES) delete process.env[name];
});

afterEach(() => {
  process.argv[1] = originalArgv1 as string;
  process.stderr.isTTY = originalStderrIsTTY;
  for (const [name, value] of Object.entries(savedAgentEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  process.stderr.write = originalStderrWrite;
  publicNpmDeps.execFile = originalExecFile;
  updateCheckerDeps.now = originalNow;
  updateCheckerDeps.toIsoString = originalToIsoString;
  if (originalPolicy === undefined) delete process.env[UPDATE_POLICY_ENV];
  else process.env[UPDATE_POLICY_ENV] = originalPolicy;
  mock.restore();
});

describe("pinned update policy", () => {
  for (const [label, cache] of Object.entries(CACHES)) {
    test(`does not enforce, warn, check, or touch update state with a ${label} cache`, async () => {
      process.env[UPDATE_POLICY_ENV] = "pinned";
      const restore = enforcingDistribution();
      const store = createStore(cache);
      const notices = createNotices();

      try {
        expect(await enforceUpdateIfRequired(store as never)).toBeUndefined();
        await showUpdateBannerIfAvailable(store as never, notices as never);
        await scheduleBackgroundCheck(store as never);
      } finally {
        restore();
      }

      expect(store.load).not.toHaveBeenCalled();
      expect(store.save).not.toHaveBeenCalled();
      expect(notices.load).not.toHaveBeenCalled();
      expect(notices.save).not.toHaveBeenCalled();
      expect(registryLookups).toBe(0);
      expect(stderrChunks.join("")).toBe("");
    });
  }

  test("a command runs with the registry unreachable and update state unreadable", async () => {
    process.env[UPDATE_POLICY_ENV] = "pinned";
    const restore = enforcingDistribution();
    publicNpmDeps.execFile = mock(async () => {
      throw new Error("outbound networking is disabled");
    });
    const readOnlyStore = {
      load: async () => {
        throw new Error("EACCES: update state is read-only");
      },
      save: async () => {
        throw new Error("EROFS: update state is read-only");
      },
    };

    try {
      expect(await enforceUpdateIfRequired(readOnlyStore as never)).toBeUndefined();
      await showUpdateBannerIfAvailable(readOnlyStore as never);
      await scheduleBackgroundCheck(readOnlyStore as never);
    } finally {
      restore();
    }

    expect(stderrChunks.join("")).toBe("");
  });
});

describe("update policy is opt-in and validated", () => {
  test("absent, enforcement, banner, and background check behave exactly as before", async () => {
    delete process.env[UPDATE_POLICY_ENV];
    const restore = enforcingDistribution();
    const store = createStore(CACHES.newer);
    const notices = createNotices();

    try {
      expect(isPinnedDeployment()).toBe(false);
      expect(await enforceUpdateIfRequired(store as never)).toStartWith("update required (");
      await showUpdateBannerIfAvailable(store as never, notices as never);
      await scheduleBackgroundCheck(store as never);
    } finally {
      restore();
    }

    expect(stderrChunks.join("")).toContain("update available");
    expect(store.save).toHaveBeenCalled();
    expect(registryLookups).toBe(1);
  });

  test("an empty value is not a declaration", () => {
    process.env[UPDATE_POLICY_ENV] = "   ";

    expect(getUpdatePolicy()).toBe("default");
    expect(stderrChunks.join("")).toBe("");
  });

  test("an unrecognized value is reported naming the setting and the value, and is not pinned", async () => {
    process.env[UPDATE_POLICY_ENV] = "immutable";
    const restore = enforcingDistribution();
    const store = createStore(CACHES.newer);

    try {
      expect(getUpdatePolicy()).toBe("default");
      expect(await enforceUpdateIfRequired(store as never)).toStartWith("update required (");
    } finally {
      restore();
    }

    const stderr = stderrChunks.join("");
    expect(stderr).toContain(UPDATE_POLICY_ENV);
    expect(stderr).toContain("immutable");
  });

  test("an unrecognized value is reported once per process", () => {
    process.env[UPDATE_POLICY_ENV] = "immutable";

    getUpdatePolicy();
    getUpdatePolicy();

    expect(stderrChunks.filter((chunk) => chunk.includes(UPDATE_POLICY_ENV))).toHaveLength(1);
  });
});
