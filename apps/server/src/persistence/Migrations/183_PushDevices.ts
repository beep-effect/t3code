import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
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
  `;
});
