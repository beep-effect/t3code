import { T } from "gt-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { parseUrl } from "@t3tools/shared/url";
import { Globe, History, RadioTower } from "lucide-react";

import type { BrowserHistoryEntry } from "~/browserHistoryStore";
import { Empty, EmptyDescription, EmptyMedia, EmptyTitle } from "~/components/ui/empty";
import { useLocalServerGroups } from "~/portDiscoveryState";
import { DiscoveryList } from "../ui/discovery-list";

import { Group, LocalServerRows, OtherLocalServers } from "./LocalServerGroups";
import { PreviewRecentUrlCard } from "./PreviewRecentUrlCard";
import { useLocalServerActions } from "./useLocalServerActions";

interface Props {
  threadRef: ScopedThreadRef;
  environmentId: EnvironmentId;
  configuredUrls?: ReadonlyArray<string> | undefined;
  recentEntries: ReadonlyArray<BrowserHistoryEntry>;
  onRemoveRecent: (url: string) => void;
  onOpenUrl: (url: string) => void;
  openDisabled: boolean;
}

export function PreviewEmptyState({
  threadRef,
  environmentId,
  configuredUrls,
  recentEntries,
  onRemoveRecent,
  onOpenUrl,
  openDisabled,
}: Props) {
  const groups = useLocalServerGroups({
    environmentId,
    threadId: threadRef.threadId,
    configuredUrls,
  });
  const serverActions = useLocalServerActions({ threadRef, openInTab: onOpenUrl });
  const actions = { ...serverActions, canOpen: serverActions.canOpen && !openDisabled };
  const hasServers = Object.values(groups).some((group) => group.length > 0);
  const recents: BrowserHistoryEntry[] = [];
  for (const entry of recentEntries) {
    if (parseUrl(entry.url) !== null) recents.push(entry);
    if (recents.length === 8) break;
  }

  if (!hasServers && recents.length === 0) {
    return (
      <Empty>
        <EmptyMedia variant="icon">
          <Globe className="size-4.5 text-muted-foreground" />
        </EmptyMedia>
        <EmptyTitle>
          <T>No preview yet</T>
        </EmptyTitle>
        <EmptyDescription>
          <T>
            Type a URL above, or run a dev script. Local servers this thread starts will show up
            here automatically.
          </T>
        </EmptyDescription>
      </Empty>
    );
  }

  return (
    <div className="scrollbar-gutter-both flex h-full min-h-0 overflow-y-auto px-5 py-8">
      <div className="mx-auto flex w-full max-w-xl flex-col gap-6">
        {recents.length > 0 ? (
          <div className="flex flex-col gap-3">
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <History className="size-4 shrink-0" />
              <h2 className="font-medium">
                <T>Recently used</T>
              </h2>
            </div>
            <DiscoveryList>
              {recents.map((entry) => (
                <PreviewRecentUrlCard
                  key={entry.url}
                  threadRef={threadRef}
                  entry={entry}
                  disabled={openDisabled}
                  onOpen={() => onOpenUrl(entry.url)}
                  onRemove={() => onRemoveRecent(entry.url)}
                />
              ))}
            </DiscoveryList>
          </div>
        ) : null}
        {hasServers ? (
          <div className="flex flex-col gap-3">
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <RadioTower className="size-4 shrink-0" />
              <h2 className="font-medium">
                <T>Local servers</T>
              </h2>
            </div>
            <div className="flex flex-col gap-5">
              <Group density="panel" title={<T>This thread</T>}>
                {groups.own.length > 0 ? (
                  <LocalServerRows
                    apps={groups.own}
                    threadRef={threadRef}
                    actions={actions}
                    density="panel"
                  />
                ) : (
                  <p className="px-1 text-xs text-muted-foreground">
                    <T>No servers running</T>
                  </p>
                )}
              </Group>
              <OtherLocalServers
                groups={groups}
                threadRef={threadRef}
                actions={actions}
                density="panel"
              />
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
