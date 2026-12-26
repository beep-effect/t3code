import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { RelayAgentAwarenessPreferences, RelayDeviceRegistrationRequest } from "./relay.ts";

export const PushDevicePreferences = Schema.Struct({
  notificationsEnabled: RelayAgentAwarenessPreferences.fields.notificationsEnabled,
  notifyOnApproval: RelayAgentAwarenessPreferences.fields.notifyOnApproval,
  notifyOnInput: RelayAgentAwarenessPreferences.fields.notifyOnInput,
  notifyOnCompletion: RelayAgentAwarenessPreferences.fields.notifyOnCompletion,
  notifyOnFailure: RelayAgentAwarenessPreferences.fields.notifyOnFailure,
});
export type PushDevicePreferences = typeof PushDevicePreferences.Type;

/** A phone this server alerts through its own Firebase project, without T3 Connect. */
export const PushDevice = Schema.Struct({
  deviceId: RelayDeviceRegistrationRequest.fields.deviceId,
  platform: Schema.Literal("android"),
  bundleId: TrimmedNonEmptyString,
  pushToken: TrimmedNonEmptyString,
  appVersion: Schema.optionalKey(TrimmedNonEmptyString),
  preferences: PushDevicePreferences,
});
export type PushDevice = typeof PushDevice.Type;

/**
 * Who a server's own alerts are addressed to. The phone holds one identity for every server, so
 * they all derive it from the phone. It never equals a T3 Connect account id.
 */
export const directPushUserId = (deviceId: string) => `direct:${deviceId}`;

export const RegisterPushDeviceResult = Schema.Struct({
  /** Whether the server has a Google key, so whether it sends alerts at all. */
  enabled: Schema.Boolean,
  /** The identity the phone gives its native code, which drops alerts addressed to any other. */
  userId: TrimmedNonEmptyString,
});
export type RegisterPushDeviceResult = typeof RegisterPushDeviceResult.Type;

export const UnregisterPushDeviceInput = Schema.Struct({
  deviceId: PushDevice.fields.deviceId,
});
export type UnregisterPushDeviceInput = typeof UnregisterPushDeviceInput.Type;

export class PushDeviceStoreError extends Schema.TaggedError<PushDeviceStoreError>()(
  "PushDeviceStoreError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not update this device's alert registration.";
  }
}
