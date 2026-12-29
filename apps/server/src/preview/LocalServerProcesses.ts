import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Array from "effect/Array";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HashMap from "effect/HashMap";
import * as HashSet from "effect/HashSet";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";

import * as MacProcessEnvironment from "../process/macProcessEnvironment.ts";
import * as ProcessLauncher from "../process/ProcessLauncher.ts";
import * as ProcessRunner from "../processRunner.ts";
import { AGENT_MCP_SERVER_ENV, AGENT_THREAD_ENV } from "./PortScanner.ts";

/** An agent sets this on a command it starts to name the server in the user's list. */
const LOCAL_SERVER_NAME_ENV = "T3CODE_SERVER_NAME";

const READ_VARIABLES = [AGENT_THREAD_ENV, LOCAL_SERVER_NAME_ENV, "PORTLESS_URL", "PORT"] as const;
/** Describe the app they are set on, so a T3 Code started as one must not pass its own on. */
const APP_VARIABLES = [LOCAL_SERVER_NAME_ENV, "PORTLESS_URL", "PORT"] as const;

/** A process as far as the server list needs it. Never carries its arguments or environment. */
export interface ServerProcess {
  readonly pid: number;
  readonly ppid: number;
  readonly pgid: number;
  readonly startedAtMillis: number | null;
  /** Attached to a terminal, unlike a shell reading a script from its input. */
  readonly hasTerminal: boolean;
  readonly threadId: string | null;
  readonly serverName: string | null;
  readonly portlessUrl: string | null;
  readonly port: number | null;
  readonly cwd: string | null;
  /** What it runs, such as `vite` or `serve.py`. */
  readonly command: string | null;
  readonly isPortlessProxy: boolean;
  /** An agent's MCP server that a T3 Code configured, or anything it started. */
  readonly isMarkedMcpServer: boolean;
  /** A shell reading commands from a person or an agent, not running one it was started with. */
  readonly isInteractiveShell: boolean;
  /** False when its command line could not be read, so it can be anything. */
  readonly isReadable: boolean;
}

export type ServerProcesses = HashMap.HashMap<number, ServerProcess>;

export class LocalServerProcesses extends Context.Service<
  LocalServerProcesses,
  {
    /**
     * `pids`, their ancestors below this server and the leaders of their process groups. Processes
     * that cannot be read are left out. `fresh` reads all of it now, for deciding what to stop.
     */
    readonly read: (
      pids: ReadonlyArray<number>,
      options?: { readonly fresh: boolean },
    ) => Effect.Effect<ServerProcesses>;
  }
>()("t3/preview/LocalServerProcesses") {}

type ProcessDetails = Omit<ServerProcess, keyof Omit<ProcessStat, "identity" | "exited">>;

interface ProcessStat {
  readonly pid: number;
  readonly ppid: number;
  readonly pgid: number;
  /** Tells apart a reused pid and, by its name, what a process became through `exec`. */
  readonly identity: string;
  readonly startedAtMillis: number | null;
  readonly hasTerminal: boolean;
  /** Waits for its parent to collect it, with no command line left. */
  readonly exited: boolean;
}

const COMMAND_TIMEOUT = Duration.seconds(5);
const MAC_PROCESS_TABLE_TTL = Duration.seconds(1);
const COMMAND_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
/** `/proc` reports start times in USER_HZ, which Linux fixes at 100 for user space. */
const PROC_TICK_MILLIS = 10;

const NO_DETAILS: ProcessDetails = {
  threadId: null,
  serverName: null,
  portlessUrl: null,
  port: null,
  cwd: null,
  command: null,
  isPortlessProxy: false,
  isMarkedMcpServer: false,
  isInteractiveShell: false,
  isReadable: false,
};

const INTERPRETER = /^(?:node|nodejs|bun|bun\.native|deno|python[\d.]*|ruby|perl|java|tsx)$/;
const INLINE_CODE_FLAGS = HashSet.make("-e", "-c", "-p", "--eval", "--print");
/** Options whose value is the next argument, which is not the script. They differ per program. */
const valueFlags = (program: string): ReadonlyArray<string> => {
  if (program.startsWith("python")) return ["-W", "-X"];
  switch (program) {
    case "node":
    case "nodejs":
    case "tsx":
      return ["-r", "--require", "--import", "--loader", "--experimental-loader", "-C"].concat(
        "--conditions",
        "--env-file",
        "--tsconfig",
      );
    case "bun":
      return ["-r", "--require", "--preload", "--cwd", "--env-file"];
    case "deno":
      return ["--config", "--import-map", "--preload", "--import"];
    case "ruby":
      return ["-r", "-C"];
    case "java":
      return ["-cp", "-classpath", "--class-path", "--module-path"];
    default:
      return [];
  }
};
const SUBCOMMAND = /^(?:bun run|deno run|deno serve|tsx watch)$/;
const SCRIPT_FILE = /\.(?:[cm]?[jt]sx?|py|rb|pl|php|jar|sh)$/;
const SAFE_LABEL = /^[@\w][\w@.:+-]{0,63}$/;
const SHELL = /^(?:ba|z|fi|da|k|mk|a|c|tc)?sh$|^nu$|^xonsh$/;
const SHELL_VALUE_FLAGS = HashSet.make("-o", "+o", "-O", "+O", "--rcfile", "--init-file");

export const AGENT_CLI =
  /^(?:claude(?:-code)?|codex|cursor-agent|opencode(?:-ai)?|gemini(?:-cli)?|grok|agy|kiro-cli|copilot|junie|pi(?:-coding-agent)?|muse|fx|amp)$/;
/** `agent` is Cursor's CLI, but also a likely name for someone's own server. */
export const OTHER_HOLDER = /^(?:agent|tmux|screen|SCREEN|zellij|dtach|abduco|sshd)$/;

const basename = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

/**
 * A short name for a command line. Arguments can hold secrets, so only a script's file name, a
 * package's name or a package script's name is ever taken from them, and nothing after the first
 * argument that is not an option.
 */
export const commandLabel = (argv: ReadonlyArray<string>): string | null => {
  // An agent CLI must be known by name, also from a folder with a space in its path.
  const file = basename(argv[0] ?? "");
  if (argv[0]?.startsWith("/") && (AGENT_CLI.test(file) || OTHER_HOLDER.test(file))) return file;
  // Setting a process title replaces the arguments with one free-form string.
  const executable = basename((argv[0] ?? "").split(" ", 1)[0]!).replace(/:$/, "");
  const safeExecutable = SAFE_LABEL.test(executable) ? executable : null;
  if (safeExecutable === null || !INTERPRETER.test(safeExecutable)) return safeExecutable;
  const program = safeExecutable.replace(/\.native$/, "");
  const flagsWithValue = valueFlags(program);
  let subcommand: string | null = null;
  let afterFlag = false;
  for (let index = 1; index < argv.length; index += 1) {
    const argument = argv[index]!;
    if (HashSet.has(INLINE_CODE_FLAGS, argument)) return program;
    if (argument === "-m") {
      const module = argv[index + 1] ?? "";
      return SAFE_LABEL.test(module) ? module : program;
    }
    if (flagsWithValue.includes(argument)) {
      index += 1;
      continue;
    }
    if (argument.startsWith("-")) {
      afterFlag = !argument.includes("=");
      continue;
    }
    if (subcommand === null && SUBCOMMAND.test(`${program} ${argument}`)) {
      subcommand = argument;
      afterFlag = false;
      continue;
    }
    if (argument.includes("://")) return program;
    const installed = /^.*\/node_modules\/(?:\.bin\/)?((?:@[^/]+\/)?[^/]+)/.exec(argument)?.[1];
    if (installed !== undefined && /^(?:@[\w.-]+\/)?[\w.-]{1,64}$/.test(installed)) {
      return installed;
    }
    const file = basename(argument);
    if (!SAFE_LABEL.test(file)) return program;
    if (SCRIPT_FILE.test(file)) return file;
    // Without a script's extension it can be the value of the option before it.
    if (afterFlag) return program;
    if (argument.includes("/")) return file;
    return subcommand === "run" ? `${program} run ${file}` : program;
  }
  return program;
};

export const isInteractiveShell = (argv: ReadonlyArray<string>): boolean => {
  // A login shell's name starts with a dash.
  if (!SHELL.test(basename(argv[0] ?? "").replace(/^-/, ""))) return false;
  for (let index = 1; index < argv.length; index += 1) {
    const argument = argv[index]!;
    if (argument === "") continue;
    if (HashSet.has(SHELL_VALUE_FLAGS, argument)) index += 1;
    // `-s` reads commands from its input, and what follows are only their arguments.
    else if (/^-[A-Za-z]*s/.test(argument)) return true;
    else if (/^-[A-Za-z]*c/.test(argument) || argument.startsWith("--command")) return false;
    else if (!/^[-+]/.test(argument)) return false;
  }
  return true;
};

const parseDetails = (
  argv: ReadonlyArray<string>,
  environment: ReadonlyArray<string>,
  cwd: string | null,
): ProcessDetails => {
  const read = (name: (typeof READ_VARIABLES)[number]) =>
    environment
      .find((entry) => entry.startsWith(`${name}=`))
      ?.slice(name.length + 1)
      .trim() || null;
  const port = Number(read("PORT"));
  return {
    threadId: read(AGENT_THREAD_ENV),
    serverName: read(LOCAL_SERVER_NAME_ENV),
    portlessUrl: read("PORTLESS_URL"),
    port: Number.isInteger(port) && port > 0 && port < 65536 ? port : null,
    cwd,
    command: commandLabel(argv),
    isPortlessProxy:
      argv.includes("proxy") && argv.some((argument) => /(?:^|\/)portless/.test(argument)),
    isMarkedMcpServer: environment.some((entry) => entry.startsWith(`${AGENT_MCP_SERVER_ENV}=`)),
    isInteractiveShell: isInteractiveShell(argv),
    isReadable: true,
  };
};

const parseProcStat = (pid: number, raw: string, bootMillis: number | null): ProcessStat | null => {
  // The command field can hold spaces and parentheses.
  const fields = raw
    .slice(raw.lastIndexOf(")") + 1)
    .trim()
    .split(" ");
  const ppid = Number(fields[1]);
  const pgid = Number(fields[2]);
  const started = fields[19];
  if (!Number.isInteger(ppid) || !Number.isInteger(pgid) || started === undefined) return null;
  return {
    pid,
    ppid,
    pgid,
    identity: `${started} ${raw.slice(raw.indexOf("(") + 1, raw.lastIndexOf(")"))}`,
    startedAtMillis: bootMillis === null ? null : bootMillis + Number(started) * PROC_TICK_MILLIS,
    hasTerminal: fields[4] !== "0",
    exited: fields[0] === "Z",
  };
};

const parsePsStats = (raw: string): HashMap.HashMap<number, ProcessStat> =>
  HashMap.fromIterable(
    raw.split("\n").flatMap((line) => {
      const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+((?:\S+\s+){4}\S+)\s*(.*)$/.exec(
        line,
      );
      if (!match) return [];
      const started = match[6]!;
      const stat: ProcessStat = {
        pid: Number(match[1]),
        ppid: Number(match[2]),
        pgid: Number(match[3]),
        identity: `${started} ${match[7]}`,
        startedAtMillis: Option.getOrNull(
          Option.map(DateTime.make(started), DateTime.toEpochMillis),
        ),
        hasTerminal: !match[4]!.startsWith("?"),
        exited: match[5]!.startsWith("Z"),
      };
      return [[stat.pid, stat] as const];
    }),
  );

const parseLsofCwds = (raw: string): HashMap.HashMap<number, string> => {
  let pid = 0;
  return HashMap.fromIterable(
    raw.split("\n").flatMap((line) => {
      if (line.startsWith("p")) pid = Number(line.slice(1));
      return line.startsWith("n/") ? [[pid, line.slice(1)] as const] : [];
    }),
  );
};

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const processLauncher = yield* ProcessLauncher.ProcessLauncher;
  const platform = yield* HostProcess.Platform;
  const hostEnvironment = yield* HostProcess.Environment;
  // What a process was started with only changes when it runs another program in its place.
  const detailsRef = yield* Ref.make(
    HashMap.empty<number, { readonly identity: string; readonly details: ProcessDetails }>(),
  );

  const withoutOwnVariables = (details: ProcessDetails): ProcessDetails => {
    const [serverName, portlessUrl, port] = APP_VARIABLES.map((name) => hostEnvironment[name]);
    return {
      ...details,
      serverName: details.serverName === serverName ? null : details.serverName,
      portlessUrl: details.portlessUrl === portlessUrl ? null : details.portlessUrl,
      port: String(details.port) === port ? null : details.port,
    };
  };

  const bootMillis = yield* Effect.cached(
    fileSystem.readFileString("/proc/stat").pipe(
      Effect.map((raw) => {
        const seconds = /^btime (\d+)$/m.exec(raw)?.[1];
        return seconds === undefined ? null : Number(seconds) * 1000;
      }),
      Effect.orElseSucceed(() => null),
    ),
  );

  const readProcStat = (pid: number) =>
    Effect.zipWith(fileSystem.readFileString(`/proc/${pid}/stat`), bootMillis, (raw, boot) =>
      parseProcStat(pid, raw, boot),
    ).pipe(Effect.orElseSucceed(() => null));

  const run = (command: string, args: ReadonlyArray<string>) =>
    processRunner
      .run({
        command,
        args,
        // `ps` prints start times without a zone, and they are read as UTC.
        env: { LC_ALL: "C", TZ: "UTC0" },
        timeout: COMMAND_TIMEOUT,
        maxOutputBytes: COMMAND_MAX_OUTPUT_BYTES,
      })
      .pipe(
        Effect.map((result) => result.stdout),
        Effect.orElseSucceed(() => ""),
      );

  // Each connected client asks once per scan, all at nearly the same time.
  const readMacStats = run("ps", ["-A", "-o", "pid=,ppid=,pgid=,tty=,stat=,lstart=,ucomm="]).pipe(
    Effect.map(parsePsStats),
  );
  const macStats = yield* Effect.cachedWithTTL(readMacStats, MAC_PROCESS_TABLE_TTL);

  const readProcDetails = (pid: number, exited: boolean) => {
    const readEntries = (file: string) =>
      fileSystem
        .readFileString(`/proc/${pid}/${file}`)
        .pipe(Effect.map((raw): ReadonlyArray<string> => raw.split("\0")));
    return Effect.zipWith(
      Effect.zip(
        readEntries("cmdline").pipe(Effect.orElseSucceed(() => null)),
        readEntries("environ").pipe(Effect.orElseSucceed((): ReadonlyArray<string> => [])),
      ),
      fileSystem.readLink(`/proc/${pid}/cwd`).pipe(Effect.orElseSucceed(() => null)),
      ([argv, environment], cwd) =>
        [
          pid,
          // It is also empty for a moment while a process runs another program in its place.
          argv === null || (argv.join("") === "" && !exited)
            ? { ...NO_DETAILS, cwd }
            : parseDetails(argv, environment, cwd),
        ] as const,
    );
  };

  const readMacDetails = Effect.fnUntraced(function* (
    pids: ReadonlyArray<number>,
    exited: HashSet.HashSet<number>,
  ) {
    const [processArguments, cwds] = yield* Effect.all([
      MacProcessEnvironment.readMacProcessVectors(pids),
      run("lsof", ["-a", "-d", "cwd", "-F", "pn", "-n", "-P", "-p", pids.join(",")]),
    ]);
    const cwdByPid = parseLsofCwds(cwds);
    return pids.map((pid) => {
      const cwd = Option.getOrNull(HashMap.get(cwdByPid, pid));
      const read = processArguments.get(pid);
      return [
        pid,
        read === undefined
          ? { ...NO_DETAILS, cwd, isReadable: HashSet.has(exited, pid) }
          : parseDetails(read.arguments, read.environment, cwd),
      ] as const;
    });
  });

  // Runs on every poll, so it is not traced.
  const read: LocalServerProcesses["Service"]["read"] = Effect.fnUntraced(
    function* (pids, options) {
      // Windows has no process groups and only lists terminals' own servers.
      if (platform === "win32" || pids.length === 0) return HashMap.empty();
      const launcherPid = yield* processLauncher.currentPid;
      const table = platform === "linux" ? null : yield* options?.fresh ? readMacStats : macStats;
      const readStat = (pid: number) =>
        table === null
          ? readProcStat(pid)
          : Effect.succeed(Option.getOrNull(HashMap.get(table, pid)));

      let stats = HashMap.empty<number, ProcessStat>();
      let unread: ReadonlyArray<number> = pids;
      while (unread.length > 0) {
        const found = (yield* Effect.forEach(unread, readStat, { concurrency: 8 })).filter(
          (stat) => stat !== null,
        );
        for (const stat of found) stats = HashMap.set(stats, stat.pid, stat);
        unread = Array.dedupe(found.flatMap((stat) => [stat.ppid, stat.pgid])).filter(
          (pid) =>
            pid > 1 && pid !== process.pid && pid !== launcherPid && !HashMap.has(stats, pid),
        );
      }

      const known = HashMap.filter(
        yield* Ref.get(detailsRef),
        (entry, pid) =>
          !options?.fresh &&
          entry.details.isReadable &&
          Option.exists(HashMap.get(stats, pid), (stat) => stat.identity === entry.identity),
      );
      const missing = globalThis.Array.from(HashMap.keys(stats)).filter(
        (pid) => !HashMap.has(known, pid),
      );
      const details =
        missing.length === 0
          ? []
          : table === null
            ? yield* Effect.forEach(
                missing,
                (pid) => readProcDetails(pid, HashMap.getUnsafe(stats, pid).exited),
                { concurrency: 8 },
              )
            : yield* readMacDetails(
                missing,
                HashSet.fromIterable(HashMap.keys(HashMap.filter(stats, (stat) => stat.exited))),
              );
      const current = details.reduce(
        (entries, [pid, entry]) =>
          HashMap.set(entries, pid, {
            identity: HashMap.getUnsafe(stats, pid).identity,
            details: withoutOwnVariables(entry),
          }),
        known,
      );
      yield* Ref.set(detailsRef, current);
      return HashMap.map(stats, ({ pid, ppid, pgid, startedAtMillis, hasTerminal }) => ({
        pid,
        ppid,
        pgid,
        startedAtMillis,
        hasTerminal,
        ...HashMap.getUnsafe(current, pid).details,
      }));
    },
  );

  return LocalServerProcesses.of({ read });
});

export const layer = Layer.effect(LocalServerProcesses, make);
