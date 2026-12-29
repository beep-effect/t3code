import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { type LocalServerApp, PreviewStopLocalServerError } from "@t3tools/contracts/preview";
import * as Effect from "effect/Effect";

import * as LocalServerApps from "../../../preview/LocalServerApps.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { LocalServersToolkit } from "./tools.ts";

const access = Effect.gen(function* () {
  const { thread } = yield* McpInvocationContext.requireThreadScope(
    yield* McpInvocationContext.McpInvocationContext,
    "This tool",
  );
  const localServers = yield* LocalServerApps.LocalServerApps;
  return { threadId: thread.threadId, localServers };
});

/** A subagent's server is its parent thread's too. A side chat's is only the side chat's. */
const isOwn = ({ owner }: LocalServerApp, caller: ThreadId): boolean =>
  owner !== null &&
  (owner.startedBy?.threadId === caller ||
    (owner.threadId === caller && owner.startedBy?.kind !== "side-chat"));

const portsOf = ({ mainPort, otherPorts }: LocalServerApp): ReadonlyArray<number> =>
  mainPort === null ? otherPorts : [mainPort, ...otherPorts];

const refuse = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

export const layer = McpToolAccess.toLayer(LocalServersToolkit, {
  t3_local_server_list: McpToolAccess.readsAsCaller(() =>
    Effect.gen(function* () {
      const { threadId, localServers } = yield* access;
      const servers = (yield* localServers.list).map((app) => ({
        name: app.name,
        url: app.url,
        mainPort: app.mainPort,
        otherPorts: app.otherPorts,
        folder: app.folder,
        startedAt: app.startedAt,
        own: isOwn(app, threadId),
        canStop: app.stop !== null && isOwn(app, threadId),
        thread:
          app.owner === null
            ? null
            : {
                threadId: app.owner.threadId,
                title: app.owner.threadTitle,
                startedBy:
                  app.owner.startedBy === null
                    ? null
                    : {
                        threadId: app.owner.startedBy.threadId,
                        title: app.owner.startedBy.title,
                      },
              },
      }));
      return { servers: servers.toSorted((a, b) => Number(b.own) - Number(a.own)) };
    }),
  ),
  t3_local_server_stop: McpToolAccess.actsAsCaller(({ port }) =>
    Effect.gen(function* () {
      const { threadId, localServers } = yield* access;
      const onPort = (yield* localServers.list).filter((app) => portsOf(app).includes(port));
      const app = onPort.find((candidate) => isOwn(candidate, threadId));
      if (app === undefined) {
        const other = onPort[0];
        if (other === undefined) {
          return yield* refuse(
            `No server started by a T3 Code thread uses port ${port}. Something else may still hold it.`,
          );
        }
        const title = other.owner?.startedBy?.title ?? other.owner?.threadTitle;
        return yield* refuse(
          `The server on port ${port} is not this thread's${title ? `. The thread "${title}" started it` : ""}. Leave it running, or ask the user to stop it.`,
        );
      }
      if (app.stop === null) {
        return yield* refuse(new PreviewStopLocalServerError({ reason: "shared-group" }).message);
      }
      yield* localServers.stop(app.stop).pipe(Effect.mapError(({ message }) => refuse(message)));
      return { name: app.name, ports: portsOf(app) };
    }),
  ),
});
