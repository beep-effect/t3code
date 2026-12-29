import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { DiscoveredLocalServer } from "@t3tools/contracts/preview";
import * as HashMap from "effect/HashMap";
import * as HashSet from "effect/HashSet";
import { describe, expect, it } from "vite-plus/test";

import { groupIntoApps, processesToStop } from "./LocalServerApps.ts";
import { commandLabel, type ServerProcess } from "./LocalServerProcesses.ts";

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
    stops: processesToStop(app, apps, processes),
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

describe("commandLabel", () => {
  it.each([
    [["/usr/bin/node", "/app/node_modules/vite/bin/vite.js", "--port", "3000"], "vite"],
    [["bun", "run", "dev", "--token=secret"], "bun run dev"],
    [["python3", "-I", "-B", "/srv/serve.py", "secret"], "serve.py"],
    [["node", "--import", "tsx", "server.ts"], "server.ts"],
    [["node", "-e", "connect('/secret.js')"], "node"],
    [["node", "--api-key", "secret", "https://host/secret"], "node"],
    [["postgres: writer secret"], "postgres"],
  ])("takes no secret from %j", (argv, expected) => {
    expect(commandLabel(argv)).toBe(expected);
  });
});
