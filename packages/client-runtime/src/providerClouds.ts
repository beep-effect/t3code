import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider, ServerProviderCloudAccount } from "@t3tools/contracts/server";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import { msg, type M, type Msg, part, plural } from "gt-i18n";

import type { EnvironmentPresentation } from "./connection/presentation.ts";
import { resolveProviderInstanceDisplayName } from "./state/providerInstanceDisplay.ts";
import { sameData } from "./state/sameData.ts";

/** How one server's way into a cloud is doing, from the snapshot this client already holds. */
export type ProviderCloudState =
  | "ready"
  | "needs-sign-in"
  | "failing"
  /** The provider has not said whether it is signed in, so it is not claimed to work. */
  | "not-checked"
  /** The server is not connected: this is what it said last. */
  | "last-known";

export interface ProviderCloudReach {
  readonly environmentId: EnvironmentId;
  readonly state: ProviderCloudState;
}

/** A subscription whose agents run in the vendor's cloud, and every server that offers it. */
export interface ProviderCloud {
  readonly id: string;
  readonly label: string;
  readonly driver: ProviderDriverKind;
  readonly instanceId: ProviderInstanceId;
  /** The provider instance as its settings name it. */
  readonly providerName: string;
  readonly iconUrl?: string;
  /**
   * Some server's instance fronts several accounts and does not report this one's own sign-in, so
   * a state here can be the provider's rather than this subscription's.
   */
  readonly statusShared: boolean;
  /** At least one, in the order the environments came in. */
  readonly reach: ReadonlyArray<ProviderCloudReach>;
}

type CloudProvider = Pick<
  ServerProvider,
  | "instanceId"
  | "driver"
  | "displayName"
  | "iconUrl"
  | "enabled"
  | "status"
  | "auth"
  | "remoteWorkspace"
  | "cloudAccounts"
>;

export interface ProviderCloudsEnvironment {
  readonly environmentId: EnvironmentId;
  readonly connected: boolean;
  /** The last ones it sent, also while it is offline. */
  readonly providers: ReadonlyArray<CloudProvider>;
}

const labelOrder = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

/** `signedIn` is what the account says of itself; without it, its instance's sign-in counts. */
function reachState(
  connected: boolean,
  provider: CloudProvider,
  signedIn: boolean | undefined,
): ProviderCloudState {
  if (!connected) return "last-known";
  if (signedIn === false || provider.auth.status === "unauthenticated") return "needs-sign-in";
  if (provider.status === "error") return "failing";
  // A warning is not a failure: one bad discovery probe leaves a working cloud usable.
  return signedIn === true || provider.auth.status === "authenticated" ? "ready" : "not-checked";
}

/** The accounts an instance offers, each with the part of the cloud's id that names it. */
function accountsOf(
  environmentId: EnvironmentId,
  provider: CloudProvider,
): ReadonlyArray<
  { readonly key: string } & Pick<ServerProviderCloudAccount, "label" | "signedIn">
> {
  const { cloudAccounts } = provider;
  if (cloudAccounts !== undefined && (cloudAccounts.length > 0 || !provider.remoteWorkspace)) {
    return cloudAccounts.map(({ id, ...account }) => ({ key: id, ...account }));
  }
  if (provider.remoteWorkspace !== true) return [];
  // Its agents run in a cloud, so it is one even when it names no account, or its server predates
  // `cloudAccounts`. Its email is the id newer ones report for the same sign-in; without one,
  // nothing says two servers mean the same subscription.
  const email = provider.auth.email?.trim();
  return email
    ? [{ key: email.toLowerCase(), label: email }]
    : [{ key: `on:${environmentId}`, label: resolveProviderInstanceDisplayName(provider) }];
}

export function deriveProviderClouds(input: {
  readonly environments: ReadonlyArray<ProviderCloudsEnvironment>;
}): ReadonlyArray<ProviderCloud> {
  const clouds = new Map<string, ProviderCloud>();
  for (const { environmentId, connected, providers } of input.environments) {
    for (const provider of providers) {
      if (!provider.enabled || provider.status === "disabled") continue;
      const accounts = accountsOf(environmentId, provider);
      for (const account of accounts) {
        const id = `cloud:${provider.driver}:${provider.instanceId}:${account.key}`;
        const known = clouds.get(id);
        const iconUrl = known?.iconUrl ?? provider.iconUrl;
        clouds.set(id, {
          id,
          label: known?.label ?? account.label,
          driver: provider.driver,
          instanceId: provider.instanceId,
          providerName: known?.providerName ?? resolveProviderInstanceDisplayName(provider),
          ...(iconUrl === undefined ? {} : { iconUrl }),
          statusShared:
            known?.statusShared === true || (accounts.length > 1 && account.signedIn === undefined),
          reach: [
            ...(known?.reach ?? []),
            { environmentId, state: reachState(connected, provider, account.signedIn) },
          ],
        });
      }
    }
  }
  return [...clouds.values()].sort(
    (left, right) => labelOrder.compare(left.label, right.label) || (left.id < right.id ? -1 : 1),
  );
}

/** The clouds of every saved environment, cached ones included. Unrelated pushes keep the value. */
export function createProviderCloudsAtom(input: {
  readonly presentationsAtom: Atom.Atom<
    ReadonlyMap<EnvironmentId, Pick<EnvironmentPresentation, "connection">>
  >;
  readonly providersByEnvironmentAtom: Atom.Atom<
    ReadonlyMap<EnvironmentId, ReadonlyArray<ServerProvider>>
  >;
}): Atom.Atom<ReadonlyArray<ProviderCloud>> {
  return Atom.make((get) => {
    const providers = get(input.providersByEnvironmentAtom);
    const next = deriveProviderClouds({
      environments: [...get(input.presentationsAtom)].map(([environmentId, { connection }]) => ({
        environmentId,
        connected: connection.phase === "connected",
        providers: providers.get(environmentId) ?? [],
      })),
    });
    const previous = Option.getOrNull(get.self<ReadonlyArray<ProviderCloud>>());
    return previous !== null && sameData(previous, next) ? previous : next;
  }).pipe(Atom.withLabel("provider-clouds"));
}

const STATE_TEXT: Record<ProviderCloudState, string | Msg> = {
  ready: msg({ context: "a provider that can be used" })`Ready`,
  "needs-sign-in": msg("Needs sign-in"),
  failing: msg({ context: "state of a cloud provider on a server" })`Failing`,
  "not-checked": msg({ context: "state of a cloud provider on a server" })`Not checked`,
  "last-known": msg({
    context: "state of a cloud provider on a server that is offline, from when it last answered",
  })`Last known`,
};

export const providerCloudStateText = (state: ProviderCloudState, m: M): string =>
  m(STATE_TEXT[state]);

/** Worst first. */
const TROUBLE: ReadonlyArray<ProviderCloudState> = [
  "needs-sign-in",
  "failing",
  "last-known",
  "not-checked",
  "ready",
];

/** The way in that most wants attention. */
export const worstCloudReach = (
  reach: ReadonlyArray<ProviderCloudReach>,
): ProviderCloudReach | undefined =>
  TROUBLE.flatMap((state) => reach.find((entry) => entry.state === state) ?? [])[0];

export const cloudNeedsAttention = (state: ProviderCloudState) =>
  state === "needs-sign-in" || state === "failing";

/**
 * A cloud in one line: its state and who offers it. Where its servers differ, the one in most
 * trouble is named.
 */
export function providerCloudSummary(
  reach: ReadonlyArray<ProviderCloudReach>,
  environmentLabel: (environmentId: EnvironmentId) => string,
  m: M,
): string {
  const worst = worstCloudReach(reach);
  if (worst === undefined) return "";
  const state = providerCloudStateText(worst.state, m);
  const server = environmentLabel(worst.environmentId);
  if (reach.length === 1) {
    return m(
      msg({
        context: "a cloud's state, and the one server it is reached through",
      })`${{ state }} · via ${{ server }}`,
    );
  }
  const servers = m(
    msg`${plural(
      { count: reach.length },
      {
        one: part`${{ count: reach.length }} server`,
        other: part`${{ count: reach.length }} servers`,
      },
    )}`,
  );
  return reach.every((entry) => entry.state === worst.state)
    ? `${state} · ${servers}`
    : m(
        msg({
          context: "a cloud's state on one named server, then how many servers offer it",
        })`${{ state }} · ${{ server }} · ${{ servers }}`,
      );
}

type EnvironmentLabel = (environmentId: EnvironmentId) => string;

/** A cloud's row under its name: its provider, unless that is the name, and the summary. */
export function providerCloudRowText(
  { label, providerName, reach }: ProviderCloud,
  environmentLabel: EnvironmentLabel,
  m: M,
): string {
  const summary = providerCloudSummary(reach, environmentLabel, m);
  return label === providerName ? summary : `${providerName} · ${summary}`;
}

/** Says whose status it is, where the agent does not tell its accounts apart. */
export const providerCloudSharedStatusNote = (
  { statusShared, providerName }: ProviderCloud,
  m: M,
): string | undefined =>
  statusShared
    ? m(msg`The status is that of ${{ provider: providerName }}, not of this subscription alone.`)
    : undefined;

/**
 * The row's text where nothing else names the servers or says whose status it is: several
 * servers get a line of their own, and so does a status the subscriptions share.
 */
export function providerCloudRowDetail(
  cloud: ProviderCloud,
  environmentLabel: EnvironmentLabel,
  m: M,
): string {
  const note = providerCloudSharedStatusNote(cloud, m);
  return [
    providerCloudRowText(cloud, environmentLabel, m),
    ...(cloud.reach.length < 2
      ? []
      : [cloud.reach.map(({ environmentId }) => environmentLabel(environmentId)).join(", ")]),
    ...(note === undefined ? [] : [note]),
  ].join("\n");
}
