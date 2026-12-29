import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { plural, part, T, useGT, Var } from "gt-react";
import { ChevronDownIcon, ChevronUpIcon } from "lucide-react";
import { memo, useState } from "react";

import { useLocalServerGroups } from "../../portDiscoveryState";
import { LocalServerRows, OtherLocalServers } from "../preview/LocalServerGroups";
import { useLocalServerActions } from "../preview/useLocalServerActions";
import { TooltipProvider } from "../ui/tooltip";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { ThreadDetailsSection } from "./ThreadDetailsSection";

const SERVER_PAGE_COUNT = 4;

interface ThreadServersPanelProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}

/**
 * The thread's local servers, with the machine's others folded below. Hidden while none run. Memoized: the
 * details card builds this element inside a render prop, so each server config push re-creates it.
 */
export const ThreadServersPanel = memo(function ThreadServersPanel(props: ThreadServersPanelProps) {
  return (
    // Adjacent rows share the hover delay, so the next row's tooltip opens at once.
    <TooltipProvider>
      <ThreadServersList key={`${props.environmentId}:${props.threadId}`} {...props} />
    </TooltipProvider>
  );
});

function ThreadServersList(props: ThreadServersPanelProps) {
  const gt = useGT();
  const groups = useLocalServerGroups(props);
  const threadRef = scopeThreadRef(props.environmentId, props.threadId);
  const actions = useLocalServerActions({ threadRef });
  const [visibleCount, setVisibleCount] = useState(SERVER_PAGE_COUNT);
  const [showsOthers, setShowsOthers] = useState(false);

  const { own, otherThreads, leftRunning } = groups;
  const otherCount = leftRunning.length + otherThreads.flatMap(({ apps }) => apps).length;
  if (own.length === 0 && otherCount === 0) return null;
  const hiddenCount = Math.max(0, own.length - visibleCount);
  const listProps = { threadRef, actions, density: "details" } as const;

  return (
    <ThreadDetailsSection
      headingId="thread-details-servers-heading"
      title={gt({ context: "thread details section: running dev servers" })`Servers`}
    >
      <div>
        <LocalServerRows {...listProps} apps={own.slice(0, SERVER_PAGE_COUNT)} />
        {/* Rows someone unfolds must not count toward the card's fit, or it would hide them again. */}
        <div data-thread-details-server-overflow>
          <LocalServerRows {...listProps} apps={own.slice(SERVER_PAGE_COUNT, visibleCount)} />
        </div>
        {own.length > SERVER_PAGE_COUNT ? (
          <ThreadDetailsControl
            variant="ghost"
            size="sm"
            onClick={() =>
              setVisibleCount(
                hiddenCount > 0 ? visibleCount + SERVER_PAGE_COUNT : SERVER_PAGE_COUNT,
              )
            }
            part="row"
            tone="muted"
            className="w-full active:scale-100"
          >
            {hiddenCount > 0 ? (
              <ChevronDownIcon aria-hidden className="size-4 shrink-0" />
            ) : (
              <ChevronUpIcon aria-hidden className="size-4 shrink-0" />
            )}
            {hiddenCount > 0 ? (
              <T>
                Show <Var>{Math.min(hiddenCount, SERVER_PAGE_COUNT)}</Var> more
              </T>
            ) : (
              <T>Show less</T>
            )}
          </ThreadDetailsControl>
        ) : null}
        {otherCount > 0 ? (
          <ThreadDetailsControl
            variant="ghost"
            size="sm"
            aria-expanded={showsOthers}
            onClick={() => setShowsOthers(!showsOthers)}
            part="row"
            tone="muted"
            className="w-full active:scale-100"
          >
            {showsOthers ? (
              <ChevronUpIcon aria-hidden className="size-4 shrink-0" />
            ) : (
              <ChevronDownIcon aria-hidden className="size-4 shrink-0" />
            )}
            {gt`${plural(
              { count: otherCount },
              {
                one: part`${{ count: otherCount }} server of other threads`,
                other: part`${{ count: otherCount }} servers of other threads`,
              },
            )}`}
          </ThreadDetailsControl>
        ) : null}
        {showsOthers && otherCount > 0 ? (
          <div data-thread-details-server-overflow className="flex flex-col gap-3 pt-1.5">
            <OtherLocalServers {...listProps} groups={groups} />
          </div>
        ) : null}
      </div>
    </ThreadDetailsSection>
  );
}
