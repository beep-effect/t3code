import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type ProviderAuthState, ProviderSetupError } from "@t3tools/contracts/providerSetup";
import type { ProviderAuthController } from "@t3tools/provider-core/server/auth";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

/** Shares the Grok Build sign-in, so changing that sign-in also releases the cloud sessions. */
export const makeCursorCloudAuth = Effect.fn("makeCursorCloudAuth")(function* (options: {
  readonly instanceId: ProviderInstanceId;
  readonly credentialBinding: NonNullable<ProviderAuthController["credentialBinding"]>;
  readonly refresh: Effect.Effect<unknown>;
}) {
  const scope = yield* Effect.scope;
  const idle: ProviderAuthState = {
    instanceId: options.instanceId,
    phase: "idle",
    flowId: null,
    authorizationUrl: null,
    expiresAt: null,
    message: null,
  };
  const refuse = (operation: string) =>
    Effect.fail(
      new ProviderSetupError({
        instanceId: options.instanceId,
        operation,
        detail:
          "Cursor Cloud uses the Grok Build sign-in. Sign in or out on Grok Build in provider settings.",
      }),
    );
  return {
    credentialBinding: options.credentialBinding,
    // Called just before the shared sign-in changes, so an immediate check would still see the old one.
    invalidate: options.refresh.pipe(
      Effect.delay("5 seconds"),
      Effect.forkIn(scope),
      Effect.asVoid,
    ),
    start: () => refuse("start"),
    complete: () => refuse("complete"),
    cancel: () => refuse("cancel"),
    logout: () => refuse("logout"),
    subscribe: () => Stream.concat(Stream.succeed(idle), Stream.never),
  } satisfies ProviderAuthController;
});
