import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isListedThreadLineage,
  type OrchestrationV2AppThread,
} from "@t3tools/contracts/orchestrationV2";
import {
  PREVIEW_URL_MAX_LENGTH,
  type DiscoveredLocalServer,
  type DiscoveredLocalServerList,
  type LocalServerApp,
  PreviewStopLocalServerError,
  type PreviewStopLocalServerInput,
} from "@t3tools/contracts/preview";
import * as Array from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as HashMap from "effect/HashMap";
import * as HashSet from "effect/HashSet";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProcessLauncher from "../process/ProcessLauncher.ts";
import { isProcessAlive } from "../serverRuntimeState.ts";
import * as LocalServerProcesses from "./LocalServerProcesses.ts";
import * as PortScanner from "./PortScanner.ts";

export interface OwnedLocalServerApp {
  readonly app: LocalServerApp;
  /** The threads that own the app and may stop it. Never sent to clients. */
  readonly ownThreadIds: ReadonlyArray<ThreadId>;
}

export class LocalServerApps extends Context.Service<
  LocalServerApps,
  {
    /** The started apps as they are now. */
    readonly list: Effect.Effect<ReadonlyArray<OwnedLocalServerApp>>;
    /** The local servers grouped into started apps: now, then whenever they change. */
    readonly watch: (
      configuredUrls: ReadonlyArray<string>,
    ) => Stream.Stream<DiscoveredLocalServerList>;
    /** Stops the whole app a listener belongs to, with every port it holds. */
    readonly stop: (
      input: PreviewStopLocalServerInput,
    ) => Effect.Effect<void, PreviewStopLocalServerError>;
  }
>()("t3/preview/LocalServerApps") {}

/** Younger than this, a server is often a test's or a build's and gone again. */
const RECENT_MILLIS = Duration.toMillis(Duration.seconds(30));
const NAME_MAX_LENGTH = 80;
const MAX_THREAD_DEPTH = 16;

const SERVICE_MANAGER = /^(?:systemd|launchd|init)$/;

const isAgentCli = ({ command }: LocalServerProcesses.ServerProcess): boolean =>
  // An npm-installed CLI is known by its package, as in `@openai/codex`.
  LocalServerProcesses.AGENT_CLI.test(command?.replace(/^@[^/]+\//, "") ?? "");

const isServiceManager = ({ command }: LocalServerProcesses.ServerProcess): boolean =>
  SERVICE_MANAGER.test(command ?? "");

/** Runs servers without being part of them, so stopping one must not end it. */
const holdsOtherWork = (process: LocalServerProcesses.ServerProcess): boolean =>
  isAgentCli(process) ||
  isServiceManager(process) ||
  LocalServerProcesses.OTHER_HOLDER.test(process.command ?? "") ||
  (process.isInteractiveShell && process.hasTerminal);

const groupsOf = (
  processes: LocalServerProcesses.ServerProcesses,
  matches: (process: LocalServerProcesses.ServerProcess) => boolean,
): HashSet.HashSet<number> =>
  HashSet.fromIterable(
    HashMap.toValues(processes)
      .filter(matches)
      .map((process) => process.pgid),
  );

/**
 * What runs an agent CLI or shell in its own process group is an app using it, so the group is the
 * app's. A T3 Code's agents have groups of their own.
 */
const startedByListener = (
  processes: LocalServerProcesses.ServerProcesses,
  process: LocalServerProcesses.ServerProcess,
  listenerPids: HashSet.HashSet<number>,
): boolean => {
  const seen = [process.pid];
  let parent = processOf(processes, process.ppid);
  while (parent?.pgid === process.pgid && !seen.includes(parent.pid)) {
    if (HashSet.has(listenerPids, parent.pid)) return true;
    seen.push(parent.pid);
    parent = processOf(processes, parent.ppid);
  }
  return false;
};

/** An MCP server passes its mark on, so only a group the CLI itself started is one. */
const isMcpServerGroup = (
  processes: LocalServerProcesses.ServerProcesses,
  pgid: number,
): boolean => {
  const leader = processOf(processes, pgid);
  const parent = processOf(processes, leader?.ppid ?? null);
  return (
    leader?.isMarkedMcpServer === true &&
    parent !== undefined &&
    isAgentCli(parent) &&
    !parent.isMarkedMcpServer
  );
};

const listenerPidsOf = (servers: ReadonlyArray<DiscoveredLocalServer>): HashSet.HashSet<number> =>
  HashSet.fromIterable(servers.flatMap(({ pid }) => (pid === null ? [] : [pid])));

interface AppGroup {
  readonly servers: Array.NonEmptyReadonlyArray<DiscoveredLocalServer>;
  readonly threadId: ThreadId | null;
  readonly name: string | null;
  readonly portlessUrl: string | null;
  /** Its listeners and what started them, nearest first. */
  readonly processIds: HashSet.HashSet<number>;
  /** False when a listener shares its process group with something Stop must not end, or may. */
  readonly canStop: boolean;
}

const ownerThreadId = (server: DiscoveredLocalServer): ThreadId | null =>
  server.terminal?.threadId ?? server.agent?.threadId ?? null;

const processOf = (processes: LocalServerProcesses.ServerProcesses, pid: number | null) =>
  pid === null ? undefined : Option.getOrUndefined(HashMap.get(processes, pid));

const cleanName = (raw: string | null): string | null =>
  raw
    ?.replace(/[\p{C}\s]+/gu, " ")
    .trim()
    .slice(0, NAME_MAX_LENGTH)
    .trim() || null;

const portlessAddress = (raw: string | null): URL | null => {
  if (raw === null || raw.length > PREVIEW_URL_MAX_LENGTH || !URL.canParse(raw)) return null;
  const url = new URL(raw);
  return url.protocol === "http:" || url.protocol === "https:" ? url : null;
};

/** The only value, or null when there are none or several. */
const single = <A>(values: Iterable<A | null | undefined>): A | null => {
  const distinct = Array.dedupe(Array.fromIterable(values).filter((value) => value != null));
  return distinct.length === 1 ? distinct[0]! : null;
};

/**
 * What another T3 Code started for its thread: an agent CLI or a terminal's shell, under any name.
 * Its parent lacks the thread's variable. An orphan's parent does too, but is the service manager.
 */
const isThreadRoot = (
  processes: LocalServerProcesses.ServerProcesses,
  process: LocalServerProcesses.ServerProcess,
  guardedGroups: HashSet.HashSet<number>,
): boolean => {
  if (process.threadId === null || process.ppid <= 1) return false;
  const parent = processOf(processes, process.ppid);
  if (parent === undefined) return true;
  return (
    parent.threadId !== process.threadId &&
    !HashSet.has(guardedGroups, parent.pgid) &&
    !isServiceManager(parent)
  );
};

/**
 * `pid` and the ancestors belonging to the same start, nearest first. It ends below anything that
 * can hold other work: an agent CLI, a terminal multiplexer or a shell someone types into.
 */
const startChain = (
  processes: LocalServerProcesses.ServerProcesses,
  pid: number,
  thread: ThreadId | null,
  guardedGroups: HashSet.HashSet<number>,
): Array.NonEmptyReadonlyArray<number> => {
  const listener = processOf(processes, pid);
  const chain: Array.NonEmptyArray<number> = [pid];
  if (listener === undefined || listener.isPortlessProxy) return chain;
  let top = listener;
  let parent = processOf(processes, listener.ppid);
  while (
    parent !== undefined &&
    !HashSet.has(guardedGroups, parent.pgid) &&
    !parent.isPortlessProxy &&
    !parent.isInteractiveShell &&
    !isThreadRoot(processes, parent, guardedGroups) &&
    // Turbo, for one, runs its tasks without the variable it was started with.
    (parent.threadId === top.threadId || (top.threadId === null && parent.threadId === thread)) &&
    !chain.includes(parent.pid)
  ) {
    chain.push(parent.pid);
    top = parent;
    parent = processOf(processes, parent.ppid);
  }
  // Without the thread's variable only the terminal's own shell above proves the chain is its job.
  const underShell =
    parent !== undefined && HashSet.has(guardedGroups, parent.pgid) && !isServiceManager(parent);
  return top.threadId === null && !underShell ? [pid] : chain;
};

/**
 * Groups listeners into started apps. Processes sharing a group, a Portless address or a start are
 * one app, always within one thread. A name or Portless address that differs below one start keeps
 * its apps apart, unless they share a process group and so can only stop together.
 */
export const groupIntoApps = (
  servers: ReadonlyArray<DiscoveredLocalServer>,
  processes: LocalServerProcesses.ServerProcesses,
  parentPids: HashSet.HashSet<number>,
): ReadonlyArray<AppGroup> => {
  const listenerPids = listenerPidsOf(servers);
  const guardedGroups = groupsOf(
    processes,
    (process) =>
      HashSet.has(parentPids, process.ppid) ||
      (holdsOtherWork(process) && !startedByListener(processes, process, listenerPids)),
  );
  const agentGroups = groupsOf(
    processes,
    (process) => isAgentCli(process) && !startedByListener(processes, process, listenerPids),
  );
  // `PortScanner` hides the tool servers of this T3 Code's agents, and this those of another's.
  // They run in the agent's process group or are marked. A terminal can run such a CLI as a server.
  const listed = servers.filter((server) => {
    const process = processOf(processes, server.pid);
    return (
      process === undefined ||
      server.terminal !== null ||
      !(HashSet.has(agentGroups, process.pgid) || isMcpServerGroup(processes, process.pgid))
    );
  });
  const listeners = listed.map((server) => {
    const process = processOf(processes, server.pid);
    const thread = ownerThreadId(server);
    const chain =
      server.pid === null ? null : startChain(processes, server.pid, thread, guardedGroups);
    const root = chain === null ? `port:${server.port}` : `${thread}:${chain.at(-1)}`;
    const guarded = process !== undefined && HashSet.has(guardedGroups, process.pgid);
    const shared = process !== undefined && !process.isPortlessProxy && !guarded;
    return {
      server,
      canStop: !guarded && process?.isReadable !== false,
      process: process?.isPortlessProxy ? undefined : process,
      chain: chain ?? [],
      thread,
      root,
      unit: shared && thread !== null ? `${thread}:${process.pgid}` : root,
    };
  });
  const units = Object.values(Object.groupBy(listeners, (listener) => listener.unit)).map(
    (members = []) => {
      const { thread, root } = members[0]!;
      const portlessUrl = single(members.map(({ process }) => process?.portlessUrl));
      const name = single(members.map(({ process }) => cleanName(process?.serverName ?? null)));
      const identity =
        portlessUrl !== null
          ? `${thread}:portless:${portlessUrl}`
          : name !== null
            ? `${root}:name:${name}`
            : null;
      return { members, root, identity };
    },
  );
  const keyed = units.flatMap(({ members, root, identity }) => {
    const key =
      identity ??
      single(units.filter((unit) => unit.root === root).map((unit) => unit.identity)) ??
      root;
    return members.map((member) => ({ ...member, key }));
  });
  return Object.values(Object.groupBy(keyed, ({ key }) => key)).flatMap((members = []) => {
    const appServers = members.map(({ server }) => server);
    if (!Array.isReadonlyArrayNonEmpty(appServers)) return [];
    return [
      {
        servers: appServers,
        threadId: members[0]!.thread,
        name: single(members.map(({ process }) => cleanName(process?.serverName ?? null))),
        portlessUrl: single(members.map(({ process }) => process?.portlessUrl)),
        processIds: HashSet.fromIterable(members.flatMap(({ chain }) => chain)),
        canStop: members.every((member) => member.canStop),
      },
    ];
  });
};

/**
 * The processes whose groups stopping `app` ends: its listeners, and what started them when that
 * joins several groups or carries the app's own name. A lone server's launcher is left alone, since
 * it can be a script doing other work.
 */
export const processesToStop = (
  app: AppGroup,
  apps: ReadonlyArray<AppGroup>,
  processes: LocalServerProcesses.ServerProcesses,
): ReadonlyArray<number> => {
  const listenerPids = Array.dedupe(app.servers.flatMap(({ pid }) => (pid === null ? [] : [pid])));
  const groupOf = (pid: number) => processOf(processes, pid)?.pgid ?? pid;
  const otherGroups = HashSet.fromIterable(
    apps
      .filter((other) => other !== app)
      .flatMap((other) => Array.fromIterable(other.processIds))
      .map(groupOf),
  );
  const joinsGroups = Array.dedupe(listenerPids.map(groupOf)).length > 1;
  const starters = Array.fromIterable(app.processIds).filter((pid) => {
    const process = processOf(processes, pid);
    if (process === undefined || listenerPids.includes(pid)) return false;
    if (HashSet.has(otherGroups, process.pgid)) return false;
    return (
      joinsGroups ||
      (app.portlessUrl !== null && process.portlessUrl === app.portlessUrl) ||
      (app.name !== null && cleanName(process.serverName) === app.name)
    );
  });
  return [...starters, ...listenerPids];
};

/**
 * Whether one of `groups` also holds something Stop must not end. The list never looks at what runs
 * beside a listener, so `processes` has to hold every member of `groups`.
 */
export const sharesGroup = (
  groups: HashSet.HashSet<number>,
  processes: LocalServerProcesses.ServerProcesses,
  servers: ReadonlyArray<DiscoveredLocalServer>,
): boolean => {
  const listenerPids = listenerPidsOf(servers);
  return HashMap.some(
    processes,
    (process) =>
      HashSet.has(groups, process.pgid) &&
      holdsOtherWork(process) &&
      !startedByListener(processes, process, listenerPids),
  );
};

/**
 * Whether one of `pids` still runs but could not be read. What it is stays unknown, so nothing may
 * be decided from its absence in `processes`.
 */
export const hasUnread = (
  pids: Iterable<number>,
  processes: LocalServerProcesses.ServerProcesses,
): boolean =>
  Array.fromIterable(pids).some(
    (pid) => processOf(processes, pid)?.isReadable !== true && isProcessAlive(pid),
  );

/**
 * The threads that own an app, from its starter and that thread's parents, nearest first. A
 * subagent's app is also its parent's, but a side chat keeps to itself what runs below it.
 */
export const ownThreadIds = (
  starterAndParents: ReadonlyArray<Pick<OrchestrationV2AppThread, "id" | "lineage">>,
): ReadonlyArray<ThreadId> => {
  const sideChat = starterAndParents.findIndex(({ lineage }) => lineage.sideChat === true);
  return starterAndParents.slice(0, sideChat === -1 ? undefined : sideChat + 1).map(({ id }) => id);
};

interface AppOwner {
  readonly owner: NonNullable<LocalServerApp["owner"]>;
  /** Where the thread works, to show an app's folder relative to it. */
  readonly workspace: string | null;
  readonly ownThreadIds: ReadonlyArray<ThreadId>;
}

/** Another T3 Code on this machine has a thread this one does not. */
const unknownOwner = (threadId: ThreadId): AppOwner => ({
  workspace: null,
  ownThreadIds: [threadId],
  owner: {
    threadId,
    threadTitle: null,
    projectTitle: null,
    canOpenThread: false,
    leftRunning: false,
    startedBy: null,
  },
});

const displayFolder = (cwd: string | null, owner: AppOwner | null): string | null => {
  if (cwd === null || cwd === "/") return null;
  const workspace = owner?.workspace?.replace(/\/+$/, "");
  const projectTitle = owner?.owner.projectTitle;
  if (workspace && projectTitle && (cwd === workspace || cwd.startsWith(`${workspace}/`))) {
    return `${projectTitle}${cwd.slice(workspace.length)}`.trim() || null;
  }
  return cwd.split("/").slice(-2).join("/").trim() || null;
};

const describeApp = (
  app: AppGroup,
  processes: LocalServerProcesses.ServerProcesses,
  owner: AppOwner | null,
  configuredUrls: HashSet.HashSet<string>,
  now: number,
): LocalServerApp => {
  const ports = Array.dedupe(app.servers.map(({ port }) => port)).toSorted((a, b) => a - b);
  const declaredPort = single(
    app.servers.map(({ pid }) => {
      const port = processOf(processes, pid)?.port;
      return port != null && ports.includes(port) ? port : null;
    }),
  );
  // The project's own preview URL says which port is its page.
  const configuredPort = single(
    app.servers.map(({ url, port }) => (HashSet.has(configuredUrls, url) ? port : null)),
  );
  const mainPort = configuredPort ?? declaredPort ?? (ports.length === 1 ? ports[0]! : null);
  const startedAtMillis = (server: DiscoveredLocalServer) =>
    processOf(processes, server.pid)?.startedAtMillis ?? null;
  const starts = app.servers.map(startedAtMillis).filter((start) => start !== null);
  const main =
    app.servers.find(({ port }) => port === mainPort) ??
    app.servers.toSorted(
      (a, b) => (startedAtMillis(a) ?? Infinity) - (startedAtMillis(b) ?? Infinity),
    )[0]!;
  const mainProcess = processOf(processes, main.pid);
  // Node names its main thread, and Linux reports that as the process.
  const processName = main.processName === "node-MainThread" ? "node" : main.processName;
  const address = portlessAddress(app.portlessUrl);
  const portlessName = cleanName(address?.hostname.split(".").slice(0, -1).join(".") ?? null);
  const [name, nameSource] =
    app.name !== null
      ? ([app.name, "agent"] as const)
      : portlessName !== null
        ? ([portlessName, "portless"] as const)
        : ([mainProcess?.command ?? processName ?? `localhost:${main.port}`, "folder"] as const);
  return {
    name,
    nameSource,
    mainPort,
    otherPorts: ports.filter((port) => port !== mainPort),
    url: address?.href ?? (mainPort === null ? null : main.url),
    owner: owner?.owner ?? null,
    processName,
    folder: displayFolder(mainProcess?.cwd ?? null, owner),
    startedAt:
      starts.length === 0 ? null : DateTime.formatIso(DateTime.makeUnsafe(Math.min(...starts))),
    recent: starts.length > 0 && starts.every((start) => now - start < RECENT_MILLIS),
    stop:
      app.threadId === null || main.pid === null || !app.canStop
        ? null
        : { pid: main.pid, port: main.port },
  };
};

const startedByKind = ({ lineage }: OrchestrationV2AppThread) =>
  lineage.sideChat === true ? ("side-chat" as const) : ("subagent" as const);

const make = Effect.gen(function* () {
  const portDiscovery = yield* PortScanner.PortDiscovery;
  const serverProcesses = yield* LocalServerProcesses.LocalServerProcesses;
  const processLauncher = yield* ProcessLauncher.ProcessLauncher;
  const threads = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;

  const group = Effect.fnUntraced(function* (
    servers: ReadonlyArray<DiscoveredLocalServer>,
    options?: { readonly fresh: boolean },
  ) {
    const owned = servers.filter((server) => ownerThreadId(server) !== null);
    const processes = yield* serverProcesses.read(
      Array.dedupe(owned.flatMap(({ pid }) => (pid === null ? [] : [pid]))),
      options,
    );
    const launcherPid = yield* processLauncher.currentPid;
    const parentPids = HashSet.make(process.pid, launcherPid ?? process.pid);
    return { processes, apps: groupIntoApps(servers, processes, parentPids) };
  });

  const findOwner = Effect.fnUntraced(function* (
    threadId: ThreadId,
  ): Effect.fn.Return<
    AppOwner,
    ProjectionStore.ProjectionStoreV2Error | ProjectStore.ProjectStoreV2Error
  > {
    const starter = yield* threads.findThread(threadId);
    let thread = starter;
    const starterAndParents = starter === null ? [] : [starter];
    for (
      let depth = 0;
      depth < MAX_THREAD_DEPTH &&
      thread !== null &&
      !isListedThreadLineage(thread.lineage) &&
      thread.lineage.parentThreadId !== null;
      depth += 1
    ) {
      const parent: OrchestrationV2AppThread | null = yield* threads.findThread(
        thread.lineage.parentThreadId,
      );
      if (parent === null) break;
      thread = parent;
      starterAndParents.push(parent);
    }
    if (starter === null || thread === null) return unknownOwner(threadId);
    const project = Option.getOrNull(
      yield* projects.get(thread.projectId, { includeDeleted: true }),
    );
    return {
      workspace: starter.worktreePath ?? project?.workspaceRoot ?? null,
      ownThreadIds: ownThreadIds(starterAndParents),
      owner: {
        threadId: thread.id,
        threadTitle: thread.title,
        projectTitle: project?.title ?? null,
        canOpenThread: thread.deletedAt === null,
        leftRunning:
          thread.settledOverride === "settled" ||
          thread.archivedAt !== null ||
          thread.deletedAt !== null,
        startedBy:
          thread.id === starter.id
            ? null
            : { kind: startedByKind(starter), threadId: starter.id, title: starter.title },
      },
    };
  });

  // Runs on every poll, so it and the thread lookups below it are not traced.
  const describe = Effect.fnUntraced(function* (
    servers: ReadonlyArray<DiscoveredLocalServer>,
    configuredUrls: HashSet.HashSet<string>,
  ) {
    const { processes, apps } = yield* group(servers);
    const threadIds = Array.dedupe(
      apps.flatMap(({ threadId }) => (threadId === null ? [] : [threadId])),
    );
    const owners = HashMap.fromIterable(
      yield* Effect.forEach(threadIds, (threadId) =>
        findOwner(threadId).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Could not read the thread of a local server", cause).pipe(
              Effect.as(unknownOwner(threadId)),
            ),
          ),
          Effect.map((owner) => [threadId, owner] as const),
        ),
      ),
    );
    const now = yield* Clock.currentTimeMillis;
    return apps.map((app): OwnedLocalServerApp => {
      const owner =
        app.threadId === null ? null : Option.getOrNull(HashMap.get(owners, app.threadId));
      return {
        app: describeApp(app, processes, owner, configuredUrls, now),
        ownThreadIds: owner?.ownThreadIds ?? [],
      };
    });
  }, Effect.withTracerEnabled(false));

  // Retaining drops what an earlier scan cached about processes when nothing polls.
  const list = portDiscovery.retain.pipe(
    Effect.andThen(portDiscovery.scan([])),
    Effect.flatMap((servers) => describe(servers, HashSet.empty())),
    Effect.scoped,
  );

  const watch: LocalServerApps["Service"]["watch"] = (configuredUrls) =>
    Stream.callback<DiscoveredLocalServerList>((queue) =>
      Effect.gen(function* () {
        const sent = yield* Ref.make<
          Pick<DiscoveredLocalServerList, "servers" | "apps"> | undefined
        >(undefined);
        const normalizedUrls = HashSet.fromIterable(
          PortScanner.normalizeConfiguredUrls(configuredUrls),
        );
        const offer = Effect.fnUntraced(function* (servers: ReadonlyArray<DiscoveredLocalServer>) {
          const described = yield* describe(servers, normalizedUrls);
          const next = { servers, apps: described.map(({ app }) => app) };
          if (Equal.equals(yield* Ref.getAndSet(sent, next), next)) return;
          yield* Queue.offer(queue, {
            ...next,
            scannedAt: DateTime.formatIso(yield* DateTime.now),
            configuredUrlProbing: true,
          });
        });
        yield* portDiscovery.retain;
        const initialSnapshot = yield* portDiscovery.scan(configuredUrls);
        yield* offer(initialSnapshot);
        // A thread's title, a settled thread and a server's age change an app between two equal
        // scans.
        yield* portDiscovery.subscribe({ configuredUrls, initialSnapshot, everyScan: true }, offer);
      }),
    );

  const stop: LocalServerApps["Service"]["stop"] = Effect.fn("LocalServerApps.stop")((input) =>
    portDiscovery.stopServer(
      input,
      Effect.fnUntraced(function* (servers, table) {
        const { processes, apps } = yield* group(servers, { fresh: true });
        if (hasUnread([input.pid], processes))
          return yield* new PreviewStopLocalServerError({ reason: "signal-failed" });
        const app = apps.find((candidate) =>
          candidate.servers.some(({ pid }) => pid === input.pid),
        );
        if (!app?.canStop)
          return yield* new PreviewStopLocalServerError({ reason: "shared-group" });
        const pids = processesToStop(app, apps, processes);
        const groups = HashSet.fromIterable(pids.map((pid) => table.get(pid)?.pgid ?? pid));
        const memberPids = Array.fromIterable(table.values()).flatMap(({ pid, pgid }) =>
          HashSet.has(groups, pgid) ? [pid] : [],
        );
        const members = yield* serverProcesses.read(memberPids, { fresh: true });
        if (hasUnread(memberPids, members))
          return yield* new PreviewStopLocalServerError({ reason: "signal-failed" });
        return sharesGroup(groups, members, servers)
          ? yield* new PreviewStopLocalServerError({ reason: "shared-group" })
          : pids;
      }),
    ),
  );

  return LocalServerApps.of({ list, watch, stop });
});

export const layer = Layer.effect(LocalServerApps, make);
