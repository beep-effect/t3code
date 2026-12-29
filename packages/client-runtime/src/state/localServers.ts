import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { DiscoveredLocalServerList, LocalServerApp } from "@t3tools/contracts/preview";
import { isLoopbackHost } from "@t3tools/shared/preview";

type LocalServerOwner = NonNullable<LocalServerApp["owner"]>;

export interface LocalServerThreadGroup {
  readonly owner: LocalServerOwner;
  readonly apps: ReadonlyArray<LocalServerApp>;
}

export interface LocalServerGroups {
  /** The open thread's, with those of its subagents. */
  readonly own: ReadonlyArray<LocalServerApp>;
  /** Live preview URLs of the project's scripts that no thread's process answers. */
  readonly configured: ReadonlyArray<LocalServerApp>;
  readonly otherThreads: ReadonlyArray<LocalServerThreadGroup>;
  /** Of settled, archived and deleted threads. */
  readonly leftRunning: ReadonlyArray<LocalServerApp>;
}

interface VisitedPage {
  readonly url: string;
  readonly lastVisitedAt: number;
  readonly title?: string | undefined;
}

export const localServerPorts = (app: LocalServerApp): ReadonlyArray<number> =>
  app.mainPort === null ? app.otherPorts : [app.mainPort, ...app.otherPorts];

export const localServerKey = (app: LocalServerApp): string =>
  `${app.owner?.threadId ?? ""}:${app.stop?.pid ?? ""}:${localServerPorts(app)[0] ?? app.url}`;

/** The thread or one of its subagents started it, so stopping it needs no question. */
export const isLocalServerOfThread = (app: LocalServerApp, threadId: ThreadId | null): boolean =>
  app.owner !== null &&
  (app.owner.threadId === threadId || app.owner.startedBy?.threadId === threadId);

/** A server without `apps` lists one app per port, named after its process. */
const appsOf = (
  list: Pick<DiscoveredLocalServerList, "servers" | "apps">,
): ReadonlyArray<LocalServerApp> =>
  list.apps ??
  list.servers.map((server): LocalServerApp => {
    const threadId = server.terminal?.threadId ?? server.agent?.threadId;
    return {
      name: server.processName ?? `localhost:${server.port}`,
      nameSource: "folder",
      mainPort: server.port,
      otherPorts: [],
      url: server.url,
      owner:
        threadId === undefined
          ? null
          : {
              threadId,
              threadTitle: null,
              projectTitle: null,
              canOpenThread: true,
              leftRunning: false,
              startedBy: null,
            },
      processName: server.processName,
      folder: null,
      startedAt: null,
      recent: false,
      stop:
        threadId === undefined || server.pid === null
          ? null
          : { pid: server.pid, port: server.port },
    };
  });

/**
 * Names an app after the page a browser tab last showed on one of its ports, when only its command
 * is known. A visit from before the app started may have been to another server on that port.
 */
const withPageTitle = (
  app: LocalServerApp,
  pages: ReadonlyArray<VisitedPage> | undefined,
): LocalServerApp => {
  if (app.nameSource !== "folder" || app.startedAt === null || !pages) return app;
  const startedAt = Date.parse(app.startedAt);
  const ports = localServerPorts(app);
  let latest: VisitedPage | null = null;
  for (const page of pages) {
    if (!page.title?.trim() || page.lastVisitedAt < startedAt) continue;
    if (latest !== null && page.lastVisitedAt <= latest.lastVisitedAt) continue;
    if (!URL.canParse(page.url)) continue;
    const url = new URL(page.url);
    const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
    if (isLoopbackHost(url.hostname) && ports.includes(port)) latest = page;
  }
  return latest?.title ? { ...app, name: latest.title.trim(), nameSource: "page-title" } : app;
};

const byPort = (a: LocalServerApp, b: LocalServerApp) =>
  (localServerPorts(a)[0] ?? 0) - (localServerPorts(b)[0] ?? 0);

export function groupLocalServers(input: {
  readonly list: Pick<DiscoveredLocalServerList, "servers" | "apps">;
  readonly threadId: ThreadId | null;
  /** The pages visited in a thread's project; null asks for the open thread's. */
  readonly visitedPages: (threadId: ThreadId | null) => ReadonlyArray<VisitedPage> | undefined;
}): LocalServerGroups {
  const own: LocalServerApp[] = [];
  const configured: LocalServerApp[] = [];
  const leftRunning: LocalServerApp[] = [];
  const otherThreads: Record<string, { owner: LocalServerOwner; apps: LocalServerApp[] }> = {};
  for (const listed of [...appsOf(input.list)].sort(byPort)) {
    const { owner } = listed;
    const app = withPageTitle(listed, input.visitedPages(owner?.threadId ?? null));
    if (owner === null) configured.push(app);
    else if (isLocalServerOfThread(app, input.threadId)) own.push(app);
    else if (app.recent) continue;
    else if (owner.leftRunning) leftRunning.push(app);
    else (otherThreads[owner.threadId] ??= { owner, apps: [] }).apps.push(app);
  }
  return {
    own,
    configured,
    leftRunning,
    // Threads this T3 Code does not know come last.
    otherThreads: Object.values(otherThreads).sort(
      (a, b) =>
        Number(a.owner.threadTitle === null) - Number(b.owner.threadTitle === null) ||
        (a.owner.threadTitle ?? "").localeCompare(b.owner.threadTitle ?? "") ||
        a.owner.threadId.localeCompare(b.owner.threadId),
    ),
  };
}
