import * as Random from "effect/Random";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

const stringify = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const encodeLimits = Schema.encodeEffect(ServerProviderUsageLimits);
const validId = Schema.is(ProviderInstanceId);

export const removeChangedUsageSnapshots = Effect.fn("UsageSnapshots.removeChanged")(function* (
  stateDir: string,
  previous: ServerSettings,
  next: ServerSettings,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const [id, entry] of Object.entries(previous.providerInstances)) {
    if (
      !validId(id) ||
      entry.usageAccess !== "allowed" ||
      Equal.equals(entry, next.providerInstances[id])
    )
      continue;
    yield* fs.remove(path.join(stateDir, "usage", "instances", id + ".json"), { force: true });
  }
});

export const makeUsageSnapshotWriter = Effect.fn("UsageSnapshots.make")(function* (
  stateDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = path.join(stateDir, "usage");
  const directory = path.join(root, "instances");
  const saved = new Map<string, string>();
  let initialized = false;
  const warn = () => Effect.logWarning("Could not synchronize a local provider usage snapshot");

  return Effect.fn("UsageSnapshots.sync")(function* (
    providers: readonly ServerProvider[],
    instances: ServerSettings["providerInstances"],
  ) {
    if (!initialized) {
      for (const dir of [root, directory]) {
        yield* fs.makeDirectory(dir, { recursive: true, mode: 0o700 });
        yield* fs.chmod(dir, 0o700);
      }
      for (const name of yield* fs.readDirectory(directory)) {
        if (name.endsWith(".json") && validId(name.slice(0, -5))) saved.set(name, "");
      }
      initialized = true;
    }
    const current = new Map<string, ServerProvider>();
    for (const provider of providers) {
      const config = instances[provider.instanceId];
      if (
        validId(provider.instanceId) &&
        config?.usageAccess === "allowed" &&
        config.driver === provider.driver &&
        provider.usageLimits &&
        !provider.usageLimits.needsUsageAccess
      ) {
        current.set(provider.instanceId + ".json", provider);
      }
    }
    for (const name of saved.keys()) {
      if (current.has(name)) continue;
      yield* fs.remove(path.join(directory, name), { force: true }).pipe(
        Effect.tap(() => Effect.sync(() => saved.delete(name))),
        Effect.catch(warn),
      );
    }
    for (const [name, provider] of current) {
      yield* Effect.gen(function* () {
        const { instanceId, driver, displayName, auth, usageLimits } = provider;
        if (!usageLimits) return;
        const {
          credentialFingerprint: _fingerprint,
          prepaidCheckedAt: _prepaidCheckedAt,
          prepaidCredits = [],
          ...usage
        } = yield* encodeLimits(usageLimits);
        const snapshot = {
          schemaVersion: "t3-usage-snapshot/v1",
          instanceId,
          driver,
          displayName: displayName ?? driver,
          account: { email: auth.email, plan: auth.label, organizationId: auth.workspaceId },
          usage,
          prepaidCredits,
        };
        const key = yield* stringify(snapshot);
        if (saved.get(name) === key && (yield* fs.exists(path.join(directory, name)))) return;
        const contents = yield* stringify({
          ...snapshot,
          writtenAt: DateTime.formatIso(yield* DateTime.now),
        });
        const temp = path.join(directory, ".usage-" + (yield* Random.nextInt) + ".tmp");
        let created = false;
        yield* Effect.scoped(
          Effect.gen(function* () {
            const file = yield* fs.open(temp, { flag: "wx", mode: 0o600 });
            created = true;
            yield* file.writeAll(new TextEncoder().encode(contents));
            yield* fs.chmod(temp, 0o600);
          }),
        ).pipe(
          Effect.andThen(fs.rename(temp, path.join(directory, name))),
          Effect.onError(() =>
            created ? fs.remove(temp, { force: true }).pipe(Effect.ignore) : Effect.void,
          ),
        );
        saved.set(name, key);
      }).pipe(Effect.catch(warn));
    }
  }, Effect.catch(warn));
});
