import { useAtomValue } from "@effect/atom-react";
import {
  type ProviderCloud,
  type ProviderCloudReach,
  type ProviderCloudState,
  providerCloudSharedStatusNote,
  providerCloudStateText,
  providerCloudRowText,
} from "@t3tools/client-runtime/provider-clouds";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { Link } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { TriangleAlertIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { useEnvironments } from "~/state/environments";
import { providerCloudsAtom } from "~/state/providerClouds";
import { textDirection } from "~/textDirection";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { Button } from "../ui/button";
import { SettingsSection } from "./settingsLayout";

/** How the line from a server to a cloud is drawn. The dashes repeat its state without colour. */
export const CLOUD_LINE: Record<
  ProviderCloudState,
  { readonly tone: string; readonly dash?: string }
> = {
  ready: { tone: "text-foreground/45" },
  "needs-sign-in": { tone: "text-warning", dash: "8 3 1 3" },
  failing: { tone: "text-destructive", dash: "12 4" },
  "not-checked": { tone: "text-muted-foreground/70", dash: "1 4" },
  "last-known": { tone: "text-muted-foreground/60", dash: "4 4" },
};

/** A state in words: only one that wants attention takes a colour. */
export const cloudStateTone = (state: ProviderCloudState) =>
  state === "needs-sign-in"
    ? "text-warning"
    : state === "failing"
      ? "text-destructive"
      : "text-muted-foreground";

function CloudStateGlyph({ state }: { readonly state: ProviderCloudState }) {
  if (state === "needs-sign-in" || state === "failing") {
    return <TriangleAlertIcon aria-hidden className="size-3 shrink-0" />;
  }
  return (
    <span
      aria-hidden
      className={cn(
        "size-2 shrink-0 rounded-full forced-colors:border",
        state === "ready" ? "bg-success" : "border border-muted-foreground",
      )}
    />
  );
}

export function CloudIcon({
  cloud,
  className,
}: {
  readonly cloud: ProviderCloud;
  readonly className: string;
}) {
  return (
    <ProviderInstanceIcon
      driverKind={cloud.driver}
      displayName={cloud.providerName}
      acpRegistryIconUrl={cloud.iconUrl}
      iconClassName={className}
    />
  );
}

/** Opens the provider's own settings on one server: a cloud has none of its own. */
function CloudSettingsButton({
  cloud,
  environmentId,
  server,
}: {
  readonly cloud: ProviderCloud;
  readonly environmentId: EnvironmentId;
  readonly server: string;
}) {
  const gt = useGT();
  return (
    <Button
      size="xs"
      variant="outline"
      aria-label={gt`Provider settings: ${{ provider: cloud.providerName }} on ${{ server }}`}
      render={
        <Link
          to="/settings/providers"
          search={{ environmentId, instanceId: cloud.instanceId }}
          hash=""
        />
      }
    >
      {gt`Provider settings`}
    </Button>
  );
}

/** Each server that offers a cloud, how that is going, and the way to its provider's settings. */
function CloudServers({
  cloud,
  labelOf,
}: {
  readonly cloud: ProviderCloud;
  readonly labelOf: (environmentId: EnvironmentId) => string;
}) {
  const m = useMessages();
  return (
    <ul className="space-y-1 text-xs">
      {cloud.reach.map(({ environmentId, state }) => {
        const server = labelOf(environmentId);
        return (
          <li key={environmentId} className="flex min-w-0 items-center gap-3">
            <div className="min-w-0 flex-1 sm:flex sm:items-center sm:gap-3">
              <p
                className="min-w-0 truncate font-medium text-foreground sm:flex-1"
                dir={textDirection(server)}
              >
                {server}
              </p>
              <p className={cn("flex shrink-0 items-center gap-1.5", cloudStateTone(state))}>
                <CloudStateGlyph state={state} />
                {providerCloudStateText(state, m)}
              </p>
            </div>
            <CloudSettingsButton cloud={cloud} environmentId={environmentId} server={server} />
          </li>
        );
      })}
    </ul>
  );
}

/** Says whose status it is, where the agent does not tell its accounts apart. */
function SharedStatusNote({ cloud }: { readonly cloud: ProviderCloud }) {
  const note = providerCloudSharedStatusNote(cloud, useMessages());
  return note === undefined ? null : (
    <p className="text-xs text-muted-foreground" dir={textDirection(note)}>
      {note}
    </p>
  );
}

/** What the map shows of a selected cloud. Nothing connects, links or forgets it. */
export function CloudDetails({
  cloud,
  reach,
  labelOf,
}: {
  readonly cloud: ProviderCloud;
  /** The ways in the map draws. */
  readonly reach: ReadonlyArray<ProviderCloudReach>;
  readonly labelOf: (environmentId: EnvironmentId) => string;
}) {
  return (
    <div className="max-w-2xl space-y-2">
      <div className="flex items-center gap-2">
        <CloudIcon cloud={cloud} className="size-4" />
        <h3
          className="min-w-0 truncate text-sm font-medium text-foreground"
          dir={textDirection(cloud.label)}
        >
          {cloud.label}
        </h3>
        {cloud.label === cloud.providerName ? null : (
          <span className="min-w-0 truncate text-muted-foreground" dir="auto">
            {cloud.providerName}
          </span>
        )}
      </div>
      <CloudServers cloud={{ ...cloud, reach }} labelOf={labelOf} />
      <SharedStatusNote cloud={cloud} />
    </div>
  );
}

/** The map's clouds for the list view, which is all there is below `md`. */
export function AgentCloudsSection() {
  const gt = useGT();
  const m = useMessages();
  const clouds = useAtomValue(providerCloudsAtom);
  const { presentationById } = useEnvironments();
  if (clouds.length === 0) return null;
  const labelOf = (environmentId: EnvironmentId) =>
    presentationById.get(environmentId)?.entry.target.label ?? "";
  return (
    <SettingsSection title={gt`Agent clouds`}>
      {clouds.map((cloud) => {
        const [only, ...others] = cloud.reach;
        const rowText = providerCloudRowText(cloud, labelOf, m);
        return (
          <div key={cloud.id} className="space-y-2 px-3 py-2.5 sm:px-4">
            {/* In a narrow column the button drops below the text and leaves it its width. */}
            <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-2">
              <CloudIcon cloud={cloud} className="size-4" />
              <div className="min-w-40 flex-1">
                <p
                  className="truncate text-sm font-medium text-foreground"
                  dir={textDirection(cloud.label)}
                >
                  {cloud.label}
                </p>
                <p className="text-xs text-muted-foreground" dir={textDirection(rowText)}>
                  {rowText}
                </p>
              </div>
              {only !== undefined && others.length === 0 ? (
                <CloudSettingsButton
                  cloud={cloud}
                  environmentId={only.environmentId}
                  server={labelOf(only.environmentId)}
                />
              ) : null}
            </div>
            {others.length > 0 ? <CloudServers cloud={cloud} labelOf={labelOf} /> : null}
            <SharedStatusNote cloud={cloud} />
          </div>
        );
      })}
    </SettingsSection>
  );
}
