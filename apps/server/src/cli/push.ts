import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import * as CliError from "effect/cli/CliError";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as GlobalFlag from "effect/cli/GlobalFlag";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as PushDevices from "../persistence/PushDevices.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  decodeFcmServiceAccount,
  FCM_SERVICE_ACCOUNT_SECRET,
  FcmServiceAccount,
  importFcmPrivateKey,
} from "../push/FcmSender.ts";
import { authLocationFlags, resolveCliAuthConfig } from "./config.ts";

class PushKeyError extends Schema.TaggedError<PushKeyError>()("PushKeyError", {
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

const encodeServiceAccount = Schema.encodeEffect(Schema.fromJsonString(FcmServiceAccount));

const readServiceAccount = Effect.fn("push.readServiceAccount")(function* () {
  const account = decodeFcmServiceAccount(
    yield* Stdio.Stdio.pipe(
      Effect.flatMap((stdio) => stdio.stdin.pipe(Stream.decodeText(), Stream.mkString)),
    ),
  );
  if (Option.isNone(account)) {
    return yield* new PushKeyError({
      detail:
        "Expected a Google service-account JSON on stdin, with project_id, client_email and private_key.",
    });
  }
  const key = yield* importFcmPrivateKey(account.value.private_key).pipe(Effect.option);
  if (Option.isNone(key)) {
    return yield* new PushKeyError({ detail: "The private_key is not a usable RSA private key." });
  }
  return account.value;
});

const storeKey = Effect.fn("push.storeKey")(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const account = yield* readServiceAccount();
  yield* secrets.set(
    FCM_SERVICE_ACCOUNT_SECRET,
    new TextEncoder().encode(yield* encodeServiceAccount(account)),
  );
  yield* Console.log(`Android alerts are on, through Firebase project ${account.project_id}.`);
});

const clearKey = Effect.fn("push.clearKey")(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  yield* secrets.remove(FCM_SERVICE_ACCOUNT_SECRET);
  yield* Console.log("Removed the Firebase key. This server no longer sends Android alerts.");
});

const printStatus = Effect.fn("push.printStatus")(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const devices = yield* PushDevices.PushDeviceRepository;
  const stored = yield* secrets.get(FCM_SERVICE_ACCOUNT_SECRET);
  const account = Option.flatMap(stored, (bytes) =>
    decodeFcmServiceAccount(new TextDecoder().decode(bytes)),
  );
  const project = Option.isNone(stored)
    ? "not set"
    : Option.match(account, {
        onNone: () => "unreadable, set the key again",
        onSome: ({ project_id }) => project_id,
      });
  yield* Console.log(
    `Firebase project: ${project}\nRegistered phones: ${(yield* devices.list()).length}`,
  );
});

export const pushCommand = Command.make("push", {
  ...authLocationFlags,
  clear: Flag.Boolean("clear").pipe(
    Flag.withDescription("Remove the key and stop sending alerts."),
    Flag.withDefault(false),
  ),
  status: Flag.Boolean("status").pipe(
    Flag.withDescription("Show the Firebase project and how many phones are registered."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Send Android alerts through your own Firebase project. Reads the service-account JSON from stdin: `t3 push < service-account.json`.",
  ),
  Command.withHandler(
    Effect.fnUntraced(
      function* (flags) {
        if (flags.clear && flags.status) {
          return yield* new PushKeyError({ detail: "Use either --clear or --status." });
        }
        const logLevel = yield* GlobalFlag.LogLevel;
        const config = yield* resolveCliAuthConfig(flags, logLevel, { quietLogs: true });
        yield* Effect.gen(function* () {
          if (flags.clear) return yield* clearKey();
          if (!flags.status) return yield* storeKey();
          // Only the status reads the database, so a key can be set whatever state that is in.
          return yield* printStatus().pipe(
            Effect.provide(PushDevices.layer.pipe(Layer.provide(SqlitePersistence.layerCliConfig))),
          );
        }).pipe(
          Effect.provide(
            ServerSecretStore.layer.pipe(
              Layer.provideMerge(ServerConfig.layer(config)),
              Layer.provideMerge(Layer.succeed(References.MinimumLogLevel, "Error")),
            ),
          ),
        );
      },
      Effect.catchTags({
        PushKeyError: (error) =>
          Effect.fail(new CliError.UserError({ cause: error, userMessage: error.message })),
      }),
    ),
  ),
);
