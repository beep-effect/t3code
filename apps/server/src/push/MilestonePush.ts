import type { MilestoneEvent } from "@t3tools/contracts/milestones";
import { projectThreadAwarenessV2 } from "@t3tools/shared/agentAwareness";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as MilestoneHub from "../milestones/MilestoneHub.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PushDevices from "../persistence/PushDevices.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { forkParked } from "../serverActivation.ts";
import * as FcmSender from "./FcmSender.ts";
import { alertData, alertKindOf, stillStands, wantsAlert } from "./milestoneAlert.ts";

// A queued message starts the next run right after this one; the thread is not done then.
const COMPLETION_HOLD = "5 seconds";
const MAX_CONCURRENT_ALERTS = 16;

/** Alerts registered phones through the owner's own Firebase project. */
export class MilestonePush extends Context.Service<
  MilestonePush,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/push/MilestonePush") {}

const make = Effect.gen(function* () {
  const hub = yield* MilestoneHub.MilestoneHub;
  const devices = yield* PushDevices.PushDeviceRepository;
  const sender = yield* FcmSender.FcmSender;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const environment = yield* ServerEnvironment.ServerEnvironmentIdentity;

  const deliver = Effect.fn("MilestonePush.deliver")(
    function* (event: MilestoneEvent) {
      const kind = alertKindOf(event);
      if (kind === null || event.threadId === null || event.projectId === null) return;
      if (!(yield* sender.isConfigured)) return;
      if (kind === "completed") yield* Effect.sleep(COMPLETION_HOLD);

      const recipients = (yield* devices.list()).filter((device) =>
        wantsAlert(device.preferences, kind),
      );
      if (recipients.length === 0) return;

      const thread = (yield* threads.getAgentAwarenessSnapshot(event.threadId)).threads[0];
      const project = yield* projects.getById(event.projectId);
      if (thread === undefined || Option.isNone(project)) return;
      const state = projectThreadAwarenessV2({
        environmentId: yield* environment.getEnvironmentId,
        project: project.value,
        thread,
      });
      if (state === null || !stillStands(kind, state)) return;

      const now = yield* Clock.currentTimeMillis;
      yield* Effect.forEach(
        recipients,
        Effect.fnUntraced(function* (device) {
          const outcome = yield* sender.send({
            token: device.pushToken,
            bundleId: device.bundleId,
            data: alertData({ event, kind, state, deviceId: device.deviceId, now }),
          });
          if (outcome === "Unregistered") yield* devices.removeToken(device);
        }),
        { concurrency: 4, discard: true },
      );
    },
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.failCause(cause as Cause.Cause<never>)
        : Effect.logWarning("Could not alert phones about a milestone", { cause }),
    ),
  );

  return MilestonePush.of({
    start: Effect.fn("MilestonePush.start")(function* () {
      const { items } = yield* hub.follow({
        cursor: null,
        filter: { types: ["thread.needs_input", "thread.run_settled"] },
      });
      yield* forkParked(
        items.pipe(
          Stream.mapEffect(
            (item) => (item._tag === "Milestone" ? deliver(item.event) : Effect.void),
            { concurrency: MAX_CONCURRENT_ALERTS, unordered: true },
          ),
          Stream.runDrain,
        ),
      );
    }),
  });
});

export const layer = Layer.effect(MilestonePush, make);
