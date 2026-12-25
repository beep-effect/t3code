import type { WorkloadEpisode, WorkloadSummary } from "@t3tools/contracts/resourceTelemetry";
import { describe, expect, it } from "vite-plus/test";

import {
  workloadAccess,
  workloadCost,
  workloadEndings,
  workloadPeriodLabel,
  workloadReport,
  workloadTokens,
  workloadUnavailable,
} from "./workloadSummary.ts";

const HOUR = 3_600_000;
const NO_TOKENS = {
  uncachedInputTokens: 0,
  cachedInputTokens: 0,
  cacheCreationTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
};
const calm: WorkloadSummary = {
  generatedAt: 24 * HOUR,
  windowStartedAt: 0,
  recordedSince: 0,
  recordedMinutes: 1440,
  starvedMinutes: 0,
  starvedCauses: [],
  averageCpuUtilization: 0.41,
  lowestAvailableMemoryBytes: 3,
  totalMemoryBytes: 10,
  totalSwapBytes: 0,
  measures: { memory: true, cpu: true, io: true, oomKills: true },
  oomKills: { machine: 0, agents: 0 },
  kills: [],
  moreKills: 0,
  episodes: [],
  moreEpisodes: 0,
  usage: {
    turns: 1,
    outcomes: { completed: 1, interrupted: 0, failed: 0, cancelled: 0, oomKilled: 0 },
    tokens: NO_TOKENS,
    estimatedCostUsd: 0,
    unpricedTurns: 0,
    incompleteTurns: 0,
    topModels: [],
  },
};
const episode = (causes: WorkloadEpisode["causes"]): WorkloadEpisode => ({
  startedAt: HOUR,
  endedAt: 2 * HOUR,
  spansGap: false,
  causes,
  worstStall: { memory: null, agentsMemory: null, cpu: null, io: null },
  lowestAvailableMemoryBytes: null,
  highestSwapUsedBytes: null,
  oomKills: { machine: 0, agents: 0 },
  heaviestAgents: [],
  otherAgentsMemoryBytes: null,
  turns: [],
  moreTurns: 0,
});
const format = { bytes: (bytes: number) => `${bytes} GB`, time: (at: number) => `${at / HOUR}h` };
const report = (changes: Partial<WorkloadSummary>) =>
  workloadReport({ ...calm, ...changes }, format);

describe("workloadReport", () => {
  it("leads with the cause, the minutes and the kills", () => {
    expect(
      report({
        starvedMinutes: 34,
        starvedCauses: ["memory", "agentsMemory"],
        episodes: [episode(["memory"])],
        moreEpisodes: 1,
        oomKills: { machine: 2, agents: 1 },
      }),
    ).toEqual({
      state: "starved",
      headline:
        "Short of memory for 34 minutes in the last 24 hours. 2 processes were killed for lack of memory, 1 of them from an agent.",
      notes: [],
    });
    expect(
      report({
        starvedMinutes: 1,
        generatedAt: HOUR,
        recordedMinutes: 60,
        starvedCauses: ["memory", "cpu"],
        episodes: [episode(["memory"])],
        moreEpisodes: 1,
      }).headline,
    ).toBe("Short of resources for 1 minute in the last hour.");
  });

  it("claims calm only for what was measured", () => {
    expect(report({})).toEqual({
      state: "calm",
      headline: "The machine was not starved in the last 24 hours.",
      notes: [],
    });
    const memoryOnly = { memory: true, cpu: false, io: false, oomKills: false };
    expect(report({ measures: memoryOnly })).toEqual({
      state: "calm",
      headline: "The machine was not short of memory in the last 24 hours.",
      notes: [
        "Not measured on this system: waiting for a CPU, waiting for storage, out-of-memory kills.",
      ],
    });
    expect(
      report({ starvedMinutes: null, measures: { ...memoryOnly, memory: false } }),
    ).toMatchObject({
      state: "unmeasured",
      headline: "CPU averaged 41% and free memory fell to 3 GB.",
    });
  });

  it("limits calm to the recorded time", () => {
    expect(report({ recordedMinutes: 65 })).toEqual({
      state: "calm",
      headline: "The machine was not starved in the recorded time.",
      notes: ["Recorded 1h 5m of the last 24 hours."],
    });
    expect(report({ recordedSince: 23 * HOUR, recordedMinutes: 60 })).toEqual({
      state: "calm",
      headline: "The machine was not starved in the recorded time.",
      notes: ["Recorded since 23h."],
    });
  });

  it("does not claim calm beside a starved gap or without a reading", () => {
    const gap = { ...episode(["memory"]), spansGap: true };
    expect(report({ recordedMinutes: 1380, episodes: [gap] })).toMatchObject({
      state: "unmeasured",
      headline: "CPU averaged 41% and free memory fell to 3 GB.",
    });
    expect(report({ recordedMinutes: 1380, episodes: [{ ...gap, causes: [] }] }).state).toBe(
      "calm",
    );
    expect(
      report({
        recordedMinutes: 0,
        averageCpuUtilization: null,
        lowestAvailableMemoryBytes: null,
        episodes: [gap],
      }),
    ).toMatchObject({ state: "unmeasured", headline: "Not enough readings in this window." });
  });

  it("explains a recording that has just started", () => {
    expect(
      report({
        recordedSince: 23 * HOUR,
        recordedMinutes: 0,
        starvedMinutes: null,
        usage: { ...calm.usage, turns: 0 },
      }),
    ).toEqual({
      state: "empty",
      headline: "Recording started at 23h. The first figures appear after a few minutes.",
      notes: ["No turns finished in this window."],
    });
  });
});

it.each([
  { tokens: null, estimatedCostUsd: 0, unpricedTurns: 0, shown: ["Not measured", "Not measured"] },
  { tokens: NO_TOKENS, estimatedCostUsd: 0, unpricedTurns: 0, shown: ["0", "$0.00"] },
  { tokens: NO_TOKENS, estimatedCostUsd: 0, unpricedTurns: 1, shown: ["0", "Unpriced"] },
  { tokens: NO_TOKENS, estimatedCostUsd: 2, unpricedTurns: 1, shown: ["0", "$2.00"] },
])("shows $shown only for what was reported", ({ shown, ...usage }) => {
  expect([workloadTokens(usage.tokens, "en"), workloadCost(usage, "en")]).toEqual(shown);
});

it("asks only a server that records and grants access", () => {
  const granted = { canReadDiagnostics: true, isPending: false, error: null };
  expect(workloadAccess(true, granted).canRead).toBe(true);
  expect(workloadAccess(undefined, granted)).toEqual({
    canRead: false,
    isPending: false,
    message: "Update this environment to record machine load.",
  });
  expect(
    workloadAccess(true, { canReadDiagnostics: false, isPending: false, error: "No access" }),
  ).toEqual({ canRead: false, isPending: false, message: "No access" });
});

it("says a machine is not connected instead of loading for as long as it retries", () => {
  const pending = { canRead: false, isPending: true, message: null };
  const readable = { canRead: true, isPending: false, message: null };
  const notConnected = "This environment is not connected.";

  expect(workloadUnavailable(pending, "reconnecting", false)).toBe(notConnected);
  expect(workloadUnavailable(readable, "offline", false)).toBe(notConnected);
  expect(workloadUnavailable(pending, "connecting", false)).toBeNull();
  expect(workloadUnavailable(readable, "connected", false)).toBeNull();
  // An answer that arrived before the connection dropped stays on screen.
  expect(workloadUnavailable(readable, "reconnecting", true)).toBeNull();
  expect(workloadUnavailable({ ...pending, message: "No access" }, "connected", false)).toBe(
    "No access",
  );
});

it("shows one time for a period within a single minute", () => {
  const time = (epochMs: number) => `minute ${Math.floor(epochMs / 60_000)}`;
  const period = { startedAt: 60_000, endedAt: 65_000, spansGap: false };

  expect(workloadPeriodLabel(period, time)).toBe("minute 1");
  expect(workloadPeriodLabel({ ...period, endedAt: 120_000 }, time)).toBe("minute 1 – minute 2");
});

describe("workloadEndings", () => {
  it("says that out-of-memory turns are part of the other endings", () => {
    const usage = {
      outcomes: { completed: 13, interrupted: 1, failed: 1, cancelled: 0, oomKilled: 1 },
    };
    expect(workloadEndings(usage)).toEqual([
      { label: "Completed", count: 13 },
      { label: "Interrupted", count: 1 },
      { label: "Failed", count: 1 },
      { label: "Of these, out of memory", count: 1 },
    ]);
  });
});
