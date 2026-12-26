import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { adjacentProjectThread, adjacentThread } from "./threadTraversal.ts";

const environmentId = EnvironmentId.make("env");
const now = "2026-01-02T00:00:00.000Z";

const thread = (id: string, project: string, hour: number, settled = false) =>
  ({
    environmentId,
    id: ThreadId.make(id),
    projectId: ProjectId.make(project),
    archivedAt: null,
    settledOverride: settled ? "settled" : null,
    snoozedUntil: null,
    latestUserMessageAt: `2026-01-01T0${hour}:00:00.000Z`,
    latestRun: null,
    updatedAt: `2026-01-01T0${hour}:00:00.000Z`,
  }) as EnvironmentThreadShell;

const scope = (key: string, ...projects: string[]) => ({
  key,
  projectRefs: projects.map((id) => ({ environmentId, projectId: ProjectId.make(id) })),
});

describe("thread traversal", () => {
  it("steps past threads settled since the list was shown, but still from the open one", () => {
    const order = {
      threads: [thread("a", "p", 1), thread("b", "p", 2), thread("c", "p", 3)],
      projects: [],
    };
    const live = [thread("a", "p", 1), thread("b", "p", 2, true), thread("c", "p", 3)];
    const next = (currentKey: string) =>
      adjacentThread({ order, live, currentKey, direction: "next", now })?.id;
    expect(next("env:a")).toBe("c");
    expect(next("env:b")).toBe("c");
    expect(next("env:c")).toBe("a");
  });

  it("opens a grouped project's most recent open thread and skips projects without one", () => {
    const order = {
      threads: [],
      projects: [scope("one", "p1"), scope("empty", "p2"), scope("group", "p3", "p4")],
    };
    const live = [
      thread("a", "p1", 1),
      thread("done", "p2", 9, true),
      thread("old", "p3", 2),
      thread("new", "p4", 5),
      thread("newest-settled", "p3", 8, true),
    ];
    const input = { order, live, currentKey: "env:a", now };
    expect(adjacentProjectThread({ ...input, direction: "next" })?.id).toBe("new");
    expect(adjacentProjectThread({ ...input, direction: "previous" })?.id).toBe("new");
  });
});
