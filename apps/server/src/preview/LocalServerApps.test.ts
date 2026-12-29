import { it as effectIt } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { DiscoveredLocalServer } from "@t3tools/contracts/preview";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HashMap from "effect/HashMap";
import * as HashSet from "effect/HashSet";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { describe, expect, it } from "vite-plus/test";

import {
  groupIntoApps,
  hasUnread,
  ownThreadIds,
  processesToStop,
  sharesGroup,
} from "./LocalServerApps.ts";
import * as MacProcessEnvironment from "../process/macProcessEnvironment.ts";
import * as ProcessRunner from "../processRunner.ts";
import {
  commandLabel,
  isInteractiveShell,
  layer as processesLayer,
  LocalServerProcesses,
  type ServerProcess,
} from "./LocalServerProcesses.ts";

const SERVER_PID = 100;

const row = (
  pid: number,
  ppid: number,
  pgid: number,
  fields: Partial<ServerProcess> = {},
): ServerProcess => ({
  pid,
  ppid,
  pgid,
  startedAtMillis: null,
  threadId: "thread-a",
  serverName: null,
  portlessUrl: null,
  port: null,
  cwd: null,
  command: "node",
  isPortlessProxy: false,
  isMarkedMcpServer: false,
  isInteractiveShell: false,
  isReadable: true,
  hasTerminal: false,
  ...fields,
});

const listener = (port: number, pid: number, threadId = "thread-a"): DiscoveredLocalServer => ({
  host: "localhost",
  port,
  url: `http://localhost:${port}`,
  processName: "node",
  pid,
  terminal: null,
  agent: { threadId: ThreadId.make(threadId) },
});

const group = (
  rows: ReadonlyArray<ServerProcess>,
  servers: ReadonlyArray<DiscoveredLocalServer>,
) => {
  const processes = HashMap.fromIterable(rows.map((process) => [process.pid, process] as const));
  const apps = groupIntoApps(servers, processes, HashSet.make(SERVER_PID));
  return apps.map((app) => ({
    ports: app.servers.map(({ port }) => port),
    stops: app.canStop ? processesToStop(app, apps, processes) : null,
  }));
};

const web = "http://web.localhost:1355";
const api = "http://api.localhost:1355";
const cli = row(200, SERVER_PID, 200, { command: "codex" });

describe("started apps", () => {
  it.each<
    readonly [
      string,
      ReadonlyArray<ServerProcess>,
      ReadonlyArray<DiscoveredLocalServer>,
      ReturnType<typeof group>,
    ]
  >([
    [
      "joins the process groups of one start and stops their launcher too",
      [cli, row(300, 200, 300), row(310, 300, 310), row(320, 300, 320)],
      [listener(3000, 310), listener(3001, 320), listener(3002, 320)],
      [{ ports: [3000, 3001, 3002], stops: [300, 310, 320] }],
    ],
    [
      "joins tasks whose runner took the thread's variable away",
      [
        row(200, SERVER_PID, 200, { command: "zsh" }),
        row(300, 200, 300, { command: "turbo" }),
        row(310, 300, 310, { threadId: null }),
        row(320, 300, 320, { threadId: null }),
      ],
      [listener(3000, 310), listener(4000, 320)],
      [{ ports: [3000, 4000], stops: [300, 310, 320] }],
    ],
    [
      "keeps two commands of one agent apart",
      [cli, row(300, 200, 300), row(310, 300, 300), row(400, 200, 400)],
      [listener(3000, 310), listener(4000, 400)],
      [
        { ports: [3000], stops: [310] },
        { ports: [4000], stops: [400] },
      ],
    ],
    [
      "keeps two Portless apps of one start apart and spares the launcher they share",
      [
        cli,
        row(300, 200, 300),
        row(310, 300, 310, { portlessUrl: web }),
        row(311, 310, 311, { portlessUrl: web }),
        row(320, 300, 320, { portlessUrl: api }),
      ],
      [listener(3000, 311), listener(4000, 320)],
      [
        { ports: [3000], stops: [310, 311] },
        { ports: [4000], stops: [320] },
      ],
    ],
    [
      "never joins one Portless address across threads",
      [
        row(300, 1, 300, { portlessUrl: web }),
        row(400, 1, 400, { portlessUrl: web, threadId: "thread-b" }),
      ],
      [listener(3000, 300), listener(4000, 400, "thread-b")],
      [
        { ports: [3000], stops: [300] },
        { ports: [4000], stops: [400] },
      ],
    ],
    [
      "does not climb into a nested agent CLI or the service manager adopting orphans",
      [
        cli,
        row(250, 200, 250, { command: "claude" }),
        row(300, 250, 300),
        row(310, 250, 310),
        row(50, 1, 50, { command: "systemd", threadId: null }),
        row(400, 50, 400),
        row(410, 50, 410),
      ],
      [listener(3000, 300), listener(3001, 310), listener(4000, 400), listener(4001, 410)],
      [
        { ports: [3000], stops: [300] },
        { ports: [3001], stops: [310] },
        { ports: [4000], stops: [400] },
        { ports: [4001], stops: [410] },
      ],
    ],
    [
      "keeps the shared Portless proxy out of the app that started it",
      [
        cli,
        row(300, 200, 300, { portlessUrl: web }),
        row(310, 300, 310, { portlessUrl: web, isPortlessProxy: true }),
      ],
      [listener(1355, 310), listener(3000, 300)],
      [
        { ports: [1355], stops: [310] },
        { ports: [3000], stops: [300] },
      ],
    ],
  ])("%s", (_name, rows, servers, expected) => {
    expect(group(rows, servers)).toEqual(expected);
  });
});

describe("what can hold other work", () => {
  it.each<readonly [string, ReadonlyArray<ServerProcess>]>([
    [
      "a shell nested in a terminal",
      [
        row(200, SERVER_PID, 200, { command: "zsh", isInteractiveShell: true }),
        row(300, 200, 300, { command: "zsh", isInteractiveShell: true }),
      ],
    ],
    ["an agent CLI known by its package", [cli, row(300, 200, 300, { command: "@openai/codex" })]],
    ["a multiplexer running commands in its panes", [row(300, 1, 300, { command: "zellij" })]],
    [
      "whatever another T3 Code started for the thread",
      [row(60, 1, 60, { threadId: null }), row(300, 60, 300, { command: "unknown" })],
    ],
  ])("is neither joined nor stopped: %s", (_name, holder) => {
    const rows = [...holder, row(310, 300, 310), row(320, 300, 320)];
    expect(group(rows, [listener(3000, 310), listener(4000, 320)])).toEqual([
      { ports: [3000], stops: [310] },
      { ports: [4000], stops: [320] },
    ]);
  });

  it("hides the tool servers of another T3 Code's agent and offers no Stop in a terminal's", () => {
    const rows = [row(300, 1, 300, { command: "claude" }), row(310, 300, 300)];
    const tool = listener(3000, 310);
    expect(group(rows, [tool])).toEqual([]);
    const terminal = { threadId: ThreadId.make("thread-a"), terminalId: "terminal" };
    expect(group(rows, [{ ...tool, terminal }])).toEqual([{ ports: [3000], stops: null }]);
  });

  it("hides another T3 Code's marked MCP servers but not what they or its agents start", () => {
    const marked = { isMarkedMcpServer: true };
    const rows = [
      row(300, 1, 300, { command: "codex" }),
      row(310, 300, 310, marked),
      row(320, 310, 320, marked),
      row(330, 300, 330),
    ];
    expect(group(rows, [listener(9000, 310), listener(3000, 320), listener(4000, 330)])).toEqual([
      { ports: [3000], stops: [320] },
      { ports: [4000], stops: [330] },
    ]);
  });

  it("lists an app that runs an agent CLI itself, with that CLI's tool server", () => {
    const rows = [cli, row(300, 200, 300), row(310, 300, 300, { command: "claude" })];
    const servers = [listener(3000, 300), listener(9000, 320)];
    const all = [...rows, row(320, 310, 300)];
    expect(group(all, servers)).toEqual([{ ports: [3000, 9000], stops: [300, 320] }]);
  });

  it("finds an agent CLI running beside a listener, but not one the listener runs", () => {
    const servers = [listener(3000, 310)];
    const shares = (cliParent: number) =>
      sharesGroup(
        HashSet.make(300),
        HashMap.fromIterable(
          [
            row(300, 200, 300, { command: "bash" }),
            row(310, 300, 300),
            row(320, cliParent, 300, { command: "claude" }),
          ].map((process) => [process.pid, process] as const),
        ),
        servers,
      );
    expect([shares(300), shares(310)]).toEqual([true, false]);
  });

  it.each([
    [["-zsh"], true],
    [["bash", "--rcfile", "/tmp/nix-shell.rc"], true],
    [["/bin/zsh", "-o", "nopromptsp", "-l"], true],
    [["zsh", "-lc", "vite"], false],
    [["bash", "-e", "dev.sh"], false],
    [["node", "server.js"], false],
  ])("reads whether %j is a shell someone types into", (argv, expected) => {
    expect(isInteractiveShell(argv)).toBe(expected);
  });
});

effectIt.effect("notices what a process became through exec", () => {
  let current = { name: "bash", argv: ["bash", "-c", "node server.js & claude"] };
  const fields = ["S", 1, 300, 300, 0, ...Array.from({ length: 14 }, () => 0), 5000];
  const fileSystem = FileSystem.layerNoop({
    readFileString: (path) =>
      Effect.sync(() => {
        if (path === "/proc/300/stat") return `300 (${current.name}) ${fields.join(" ")}`;
        return path === "/proc/300/cmdline" ? current.argv.join("\0") : "";
      }),
    readLink: () => Effect.succeed("/"),
  });
  return Effect.gen(function* () {
    const processes = yield* LocalServerProcesses;
    const command = (options?: { readonly fresh: boolean }) =>
      Effect.map(processes.read([300], options), (read) =>
        Option.getOrNull(Option.map(HashMap.get(read, 300), (process) => process.command)),
      );
    const readable = (options: { readonly fresh: boolean }) =>
      Effect.map(processes.read([300], options), (read) => HashMap.getUnsafe(read, 300).isReadable);
    expect(yield* command()).toBe("bash");
    current = { name: "claude", argv: ["claude"] };
    expect(yield* command()).toBe("claude");
    // A program can keep the name the system knows it by.
    current = { name: "claude", argv: ["codex"] };
    expect(yield* command({ fresh: true })).toBe("codex");
    // Its arguments are gone for a moment while it becomes another program.
    current = { name: "claude", argv: [""] };
    expect(yield* readable({ fresh: true })).toBe(false);
  }).pipe(
    Effect.provide(
      processesLayer.pipe(
        Layer.provide([
          fileSystem,
          Layer.succeed(
            ProcessRunner.ProcessRunner,
            ProcessRunner.ProcessRunner.of({ run: () => Effect.die("unused on Linux") }),
          ),
          Layer.succeed(HostProcess.Platform, "linux"),
        ]),
      ),
    ),
  );
});

effectIt.effect("never takes a process it could not read for a harmless one", () => {
  const alive = process.pid;
  const line = (state: string) => `${alive} 1 ${alive} ?? ${state} Mon Dec 28 10:00:00 2026 node\n`;
  const unreadWhen = (ps: string) =>
    Effect.gen(function* () {
      const processes = yield* LocalServerProcesses;
      return hasUnread([alive], yield* processes.read([alive], { fresh: true }));
    }).pipe(
      Effect.provide(
        processesLayer.pipe(
          Layer.provide([
            FileSystem.layerNoop({}),
            Layer.succeed(
              ProcessRunner.ProcessRunner,
              ProcessRunner.ProcessRunner.of({
                run: ({ command }) =>
                  Effect.succeed({
                    stdout: command === "ps" ? ps : "",
                    stderr: "",
                    code: ChildProcessSpawner.ExitCode(0),
                    timedOut: false,
                    stdoutTruncated: false,
                    stderrTruncated: false,
                    stdoutInvalidUtf8: false,
                    stderrInvalidUtf8: false,
                  }),
              }),
            ),
            Layer.succeed(HostProcess.Platform, "darwin"),
          ]),
        ),
      ),
      Effect.provideService(MacProcessEnvironment.NativeBinding, null),
    );
  return Effect.gen(function* () {
    expect(yield* unreadWhen("")).toBe(true);
    expect(yield* unreadWhen(line("S"))).toBe(true);
    // An exited process its parent has not collected has nothing left to read.
    expect(yield* unreadWhen(line("Z"))).toBe(false);
  });
});

it.each([
  [["main"], ["main"]],
  [
    ["inner", "outer", "main"],
    ["inner", "outer", "main"],
  ],
  [
    ["helper", "side chat", "main"],
    ["helper", "side chat"],
  ],
])("an app started by the first of %j belongs to %j", (threads, own) => {
  const starterAndParents = threads.map((id, index) => ({
    id: ThreadId.make(id),
    lineage: {
      parentThreadId: threads[index + 1] === undefined ? null : ThreadId.make(threads[index + 1]!),
      relationshipToParent: id === "main" ? null : ("subagent" as const),
      rootThreadId: ThreadId.make("main"),
      ...(id === "side chat" ? { sideChat: true } : {}),
    },
  }));
  expect(ownThreadIds(starterAndParents)).toEqual(own);
});

describe("commandLabel", () => {
  it.each([
    [["/usr/bin/node", "/app/node_modules/vite/bin/vite.js", "--port", "3000"], "vite"],
    [["bun", "run", "dev", "--token=secret"], "bun run dev"],
    [["python3", "-I", "-B", "/srv/serve.py", "secret"], "serve.py"],
    [["node", "--import", "tsx", "server.ts"], "server.ts"],
    [["node", "-e", "connect('/secret.js')"], "node"],
    [["node", "--api-key", "secret", "https://host/secret"], "node"],
    [["postgres: writer secret"], "postgres"],
    [["/Users/me/Application Support/bin/claude", "--token", "secret"], "claude"],
    [["bun", "dev", "--token", "abc/secret"], "bun"],
    [["deno", "run", "-r", "main.ts", "x/secret"], "main.ts"],
    [["perl", "-W", "app.pl", "x/secret"], "app.pl"],
    [["java", "com.example.Main", "--password", "x/secret"], "java"],
    [["deno", "run", "--allow-net", "server.ts"], "server.ts"],
    [["node", "--require", "/app/node_modules/tsx/preflight.cjs", "server.ts"], "server.ts"],
  ])("takes no secret from %j", (argv, expected) => {
    expect(commandLabel(argv)).toBe(expected);
  });
});
