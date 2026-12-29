import { expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PreviewStopLocalServerInput } from "@t3tools/contracts/preview";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as LocalServerApps from "../../../preview/LocalServerApps.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as LocalServersHandlers from "./handlers.ts";
import { LocalServersToolkit } from "./tools.ts";

const parent = ThreadId.make("parent");
const subagent = ThreadId.make("subagent");
const sideChat = ThreadId.make("side-chat");
const stranger = ThreadId.make("stranger");

const app = (
  pid: number,
  mainPort: number,
  threadId: ThreadId,
  startedBy: ThreadId | null = null,
  kind: "subagent" | "side-chat" = "subagent",
): LocalServerApps.OwnedLocalServerApp => ({
  ownThreadIds: [
    ...(startedBy === null ? [] : [startedBy]),
    ...(kind === "side-chat" ? [] : [threadId]),
  ],
  app: {
    name: `app ${pid}`,
    nameSource: "agent",
    mainPort,
    otherPorts: [mainPort + 1],
    url: `http://localhost:${mainPort}`,
    owner: {
      threadId,
      threadTitle: `Thread ${threadId}`,
      projectTitle: null,
      canOpenThread: true,
      leftRunning: false,
      startedBy: startedBy === null ? null : { kind, threadId: startedBy, title: "Helper" },
    },
    processName: "node",
    folder: null,
    startedAt: null,
    recent: false,
    stop: { pid, port: mainPort },
  },
});

it.effect("stops only the servers of the calling thread and its subagents", () =>
  Effect.gen(function* () {
    const stopped: Array<PreviewStopLocalServerInput> = [];
    const layerBase = Layer.merge(
      Layer.succeed(
        LocalServerApps.LocalServerApps,
        LocalServerApps.LocalServerApps.of({
          list: Effect.succeed([
            app(1, 3000, stranger),
            app(2, 4000, parent),
            app(3, 5000, parent, subagent),
            app(4, 6000, parent, sideChat, "side-chat"),
          ]),
          watch: () => Stream.empty,
          stop: (input) =>
            Effect.sync(() => {
              stopped.push(input);
            }),
        }),
      ),
      McpToolAccessTestkit.liveThreadsLayer,
    );
    const toolkit = yield* LocalServersToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(LocalServersHandlers.layer).pipe(
          Layer.provide(layerBase),
        ),
      ),
    );
    const call = <Name extends keyof typeof LocalServersToolkit.tools>(
      caller: ThreadId,
      name: Name,
      params: Parameters<typeof toolkit.handle<Name>>[1],
    ) =>
      toolkit.handle(name, params).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map((parts) => parts.at(-1)?.result),
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          environmentId: EnvironmentId.make("environment"),
          requestNamespace: "session",
          thread: {
            threadId: caller,
            providerSessionId: "session",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set<McpInvocationContext.McpCapability>(),
          issuedAt: 0,
        }),
        Effect.provide(layerBase),
      );

    expect(yield* call(parent, "t3_local_server_list", {})).toMatchObject({
      servers: [
        { mainPort: 4000, own: true, canStop: true },
        { mainPort: 5000, own: true, canStop: true, thread: { startedBy: { title: "Helper" } } },
        { mainPort: 3000, own: false, canStop: false, thread: { title: "Thread stranger" } },
        { mainPort: 6000, own: false, canStop: false },
      ],
    });
    for (const [caller, port] of [
      [parent, 3000],
      [parent, 6000],
      [subagent, 4000],
      [parent, 9999],
    ] as const) {
      expect(yield* call(caller, "t3_local_server_stop", { port })).toMatchObject({
        _tag: "OrchestratorMcpFailure",
        code: "invalid_request",
      });
    }
    expect(stopped).toEqual([]);

    expect(yield* call(parent, "t3_local_server_stop", { port: 4001 })).toEqual({
      name: "app 2",
      ports: [4000, 4001],
    });
    yield* call(parent, "t3_local_server_stop", { port: 5000 });
    yield* call(subagent, "t3_local_server_stop", { port: 5000 });
    yield* call(sideChat, "t3_local_server_stop", { port: 6000 });
    expect(stopped.map(({ pid }) => pid)).toEqual([2, 3, 3, 4]);
  }),
);
