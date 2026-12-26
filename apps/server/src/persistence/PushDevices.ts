import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import { PushDevice, PushDevicePreferences } from "@t3tools/contracts/pushDevice";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";

import { type PushDeviceRepositoryError, PersistenceSqlError } from "./Errors.ts";

export const PushDeviceRecord = Schema.Struct({
  deviceId: PushDevice.fields.deviceId,
  bundleId: PushDevice.fields.bundleId,
  pushToken: PushDevice.fields.pushToken,
  preferences: Schema.fromJsonString(PushDevicePreferences),
});
export type PushDeviceRecord = typeof PushDeviceRecord.Type;

const UpsertRow = Schema.Struct({
  ...PushDeviceRecord.fields,
  sessionId: AuthSessionId,
  platform: PushDevice.fields.platform,
  appVersion: Schema.NullOr(Schema.String),
  updatedAt: Schema.DateTimeUtcFromString,
});

const DeviceInput = Schema.Struct({ deviceId: Schema.String });
const TokenInput = Schema.Struct({ deviceId: Schema.String, pushToken: Schema.String });

/** Phones this server alerts itself, each tied to the session that registered it. */
export class PushDeviceRepository extends Context.Service<
  PushDeviceRepository,
  {
    /** Leaves out phones whose session was revoked, so cutting a phone off also stops its alerts. */
    readonly list: () => Effect.Effect<ReadonlyArray<PushDeviceRecord>, PushDeviceRepositoryError>;
    readonly upsert: (
      sessionId: AuthSessionId,
      device: PushDevice,
    ) => Effect.Effect<void, PushDeviceRepositoryError>;
    readonly remove: (deviceId: string) => Effect.Effect<void, PushDeviceRepositoryError>;
    /** Removes the phone only while it still has this token; it may have registered a new one. */
    readonly removeToken: (input: {
      readonly deviceId: string;
      readonly pushToken: string;
    }) => Effect.Effect<void, PushDeviceRepositoryError>;
  }
>()("t3/persistence/PushDevices/PushDeviceRepository") {}

const sqlError = (operation: string) => (cause: unknown) =>
  new PersistenceSqlError({ operation, cause });

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Not a numbered migration: those ids belong to upstream, and a fork's own would collide.
  yield* sql`
    CREATE TABLE IF NOT EXISTS push_devices (
      device_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      platform TEXT NOT NULL,
      bundle_id TEXT NOT NULL,
      push_token TEXT NOT NULL,
      app_version TEXT,
      preferences_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `.pipe(Effect.mapError(sqlError("PushDeviceRepository.createTable")));

  const listRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: PushDeviceRecord,
    execute: () => sql`
      SELECT
        push_devices.device_id AS "deviceId",
        push_devices.bundle_id AS "bundleId",
        push_devices.push_token AS "pushToken",
        push_devices.preferences_json AS "preferences"
      FROM push_devices
      INNER JOIN auth_sessions ON auth_sessions.session_id = push_devices.session_id
      WHERE auth_sessions.revoked_at IS NULL
      ORDER BY push_devices.device_id
    `,
  });

  const upsertRow = SqlSchema.void({
    Request: UpsertRow,
    execute: (row) => sql`
      INSERT INTO push_devices (
        device_id, session_id, platform, bundle_id, push_token, app_version,
        preferences_json, updated_at
      )
      VALUES (
        ${row.deviceId}, ${row.sessionId}, ${row.platform}, ${row.bundleId}, ${row.pushToken},
        ${row.appVersion}, ${row.preferences}, ${row.updatedAt}
      )
      ON CONFLICT (device_id) DO UPDATE SET
        session_id = excluded.session_id,
        platform = excluded.platform,
        bundle_id = excluded.bundle_id,
        push_token = excluded.push_token,
        app_version = excluded.app_version,
        preferences_json = excluded.preferences_json,
        updated_at = excluded.updated_at
    `,
  });

  const removeRow = SqlSchema.void({
    Request: DeviceInput,
    execute: ({ deviceId }) => sql`DELETE FROM push_devices WHERE device_id = ${deviceId}`,
  });

  const removeTokenRow = SqlSchema.void({
    Request: TokenInput,
    execute: ({ deviceId, pushToken }) => sql`
      DELETE FROM push_devices WHERE device_id = ${deviceId} AND push_token = ${pushToken}
    `,
  });

  return PushDeviceRepository.of({
    list: Effect.fn("PushDeviceRepository.list")(function* () {
      return yield* listRows(undefined).pipe(
        NodeSqliteClient.readOnly,
        Effect.mapError(sqlError("PushDeviceRepository.list")),
      );
    }),
    upsert: Effect.fn("PushDeviceRepository.upsert")(function* (sessionId, device) {
      yield* upsertRow({
        ...device,
        sessionId,
        appVersion: device.appVersion ?? null,
        updatedAt: yield* DateTime.now,
      }).pipe(Effect.mapError(sqlError("PushDeviceRepository.upsert")));
    }),
    remove: Effect.fn("PushDeviceRepository.remove")(function* (deviceId) {
      yield* removeRow({ deviceId }).pipe(Effect.mapError(sqlError("PushDeviceRepository.remove")));
    }),
    removeToken: Effect.fn("PushDeviceRepository.removeToken")(function* (input) {
      yield* removeTokenRow(input).pipe(
        Effect.mapError(sqlError("PushDeviceRepository.removeToken")),
      );
    }),
  });
});

export const layer = Layer.effect(PushDeviceRepository, make);
