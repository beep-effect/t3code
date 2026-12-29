import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { LocalServerApp } from "@t3tools/contracts/preview";
import { describe, expect, it } from "vite-plus/test";

import { groupLocalServers } from "./localServers.ts";

type Owner = NonNullable<LocalServerApp["owner"]>;

const app = (
  name: string,
  owner: Partial<Owner> & { readonly thread: string },
  fields: Partial<LocalServerApp> = {},
): LocalServerApp => {
  const { thread, ...rest } = owner;
  return {
    name,
    nameSource: "folder",
    mainPort: 3000,
    otherPorts: [3001],
    url: "http://localhost:3000",
    owner: {
      threadId: ThreadId.make(thread),
      threadTitle: thread,
      projectTitle: "Project",
      canOpenThread: true,
      leftRunning: false,
      startedBy: null,
      ...rest,
    },
    processName: "node",
    folder: name,
    startedAt: "2026-01-01T12:00:00.000Z",
    recent: false,
    stop: null,
    ...fields,
  };
};

const group = (
  apps: ReadonlyArray<LocalServerApp>,
  pages: Parameters<typeof groupLocalServers>[0]["visitedPages"] = () => undefined,
) =>
  groupLocalServers({
    list: { servers: [], apps },
    threadId: ThreadId.make("open"),
    visitedPages: pages,
  });

describe("groupLocalServers", () => {
  it("keeps the open thread's servers first and holds back only other threads' new ones", () => {
    const groups = group([
      app("own", { thread: "open", leftRunning: true }, { recent: true }),
      app("other", { thread: "other" }),
      app("other new", { thread: "other" }, { recent: true }),
      app("unknown", { thread: "a", threadTitle: null }),
      app("left", { thread: "settled", leftRunning: true }),
    ]);
    expect(groups.own.map(({ name }) => name)).toEqual(["own"]);
    expect(groups.otherThreads.map(({ apps }) => apps.map(({ name }) => name))).toEqual([
      ["other"],
      ["unknown"],
    ]);
    expect(groups.leftRunning.map(({ name }) => name)).toEqual(["left"]);
  });

  it("names an app after a page only when it was visited on its ports since the app started", () => {
    const page = (title: string, url: string, visited: string) => ({
      title,
      url,
      lastVisitedAt: Date.parse(visited),
    });
    const named = (...pages: ReadonlyArray<ReturnType<typeof page>>) =>
      group([app("folder", { thread: "open" })], () => pages as never).own[0]?.name;
    expect(named(page("Shop", "http://localhost:3001/", "2026-01-01T12:05:00Z"))).toBe("Shop");
    expect(named(page("Earlier", "http://localhost:3000/", "2026-01-01T11:00:00Z"))).toBe("folder");
    expect(named(page("Elsewhere", "https://example.com:3000/", "2026-01-01T12:05:00Z"))).toBe(
      "folder",
    );
  });
});
