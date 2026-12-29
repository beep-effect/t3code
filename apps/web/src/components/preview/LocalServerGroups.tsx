import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  localServerKey,
  type LocalServerGroups as Groups,
} from "@t3tools/client-runtime/state/local-servers";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { LocalServerApp } from "@t3tools/contracts/preview";
import { T } from "gt-react";
import type { ReactNode } from "react";

import { useQuietThreadShellSelector } from "~/state/entities";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";

import { Button } from "../ui/button";
import { DiscoveryList } from "../ui/discovery-list";
import { GoToThreadButton, LocalServerRow, type LocalServerDensity } from "./LocalServerRow";
import type { LocalServerActions } from "./useLocalServerActions";

interface ListProps {
  readonly threadRef: ScopedThreadRef;
  readonly actions: LocalServerActions;
  readonly density: LocalServerDensity;
}

export function LocalServerRows({
  apps,
  ...props
}: ListProps & {
  readonly apps: ReadonlyArray<LocalServerApp>;
  readonly showThread?: boolean;
}) {
  const rows = apps.map((app) => <LocalServerRow key={localServerKey(app)} app={app} {...props} />);
  return props.density === "panel" ? <DiscoveryList>{rows}</DiscoveryList> : rows;
}

/** Everything but the open thread's own servers: other threads' by thread, then those left running. */
export function OtherLocalServers({ groups, ...props }: ListProps & { readonly groups: Groups }) {
  const { actions } = props;
  const stoppable = groups.leftRunning.filter(actions.canStop);
  return (
    <>
      {groups.configured.length > 0 ? (
        <Group density={props.density} title={<T>This project's preview addresses</T>}>
          <LocalServerRows {...props} apps={groups.configured} />
        </Group>
      ) : null}
      {groups.otherThreads.map(({ owner, apps }) => (
        <ThreadGroup key={owner.threadId} {...props} owner={owner} apps={apps} />
      ))}
      {groups.leftRunning.length > 0 ? (
        <Group
          density={props.density}
          title={<T>Left running</T>}
          subtitle={<T>From settled threads</T>}
          action={
            stoppable.length > 0 ? (
              <Button size="xs" variant="outline" onClick={() => void actions.stopAll(stoppable)}>
                <T>Stop all</T>
              </Button>
            ) : null
          }
        >
          <LocalServerRows {...props} apps={groups.leftRunning} showThread />
        </Group>
      ) : null}
    </>
  );
}

function ThreadGroup({ owner, apps, ...props }: ListProps & Groups["otherThreads"][number]) {
  // A server without `apps` sends no titles.
  const shellTitle = useQuietThreadShellSelector(
    scopeThreadRef(props.threadRef.environmentId, owner.threadId),
    (shell) => shell?.title ?? null,
  );
  const title = owner.threadTitle ?? shellTitle;
  return (
    <Group
      density={props.density}
      title={title === null ? <T>Another T3 Code on this machine</T> : title}
      titleDirection={title === null ? undefined : textDirection(title)}
      subtitle={owner.projectTitle}
      action={
        owner.canOpenThread ? (
          <GoToThreadButton
            threadRef={scopeThreadRef(props.threadRef.environmentId, owner.threadId)}
          />
        ) : null
      }
    >
      <LocalServerRows {...props} apps={apps} />
    </Group>
  );
}

export function Group({
  density,
  title,
  titleDirection,
  subtitle,
  action,
  children,
}: {
  readonly density: LocalServerDensity;
  readonly title: ReactNode;
  readonly titleDirection?: ReturnType<typeof textDirection>;
  readonly subtitle?: ReactNode;
  readonly action?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <section className={cn("flex flex-col", density === "panel" && "gap-1.5")}>
      <div
        className={cn(
          "flex items-end justify-between gap-2",
          density === "panel" ? "px-1" : "px-2.5",
        )}
      >
        <div className="flex min-w-0 flex-col">
          <h3 dir={titleDirection} className="truncate text-xs font-medium text-foreground">
            {title}
          </h3>
          {subtitle ? (
            <span dir="auto" className="truncate text-xs text-muted-foreground">
              {subtitle}
            </span>
          ) : null}
        </div>
        {action}
      </div>
      {children}
    </section>
  );
}
