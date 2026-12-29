import { useNavigate } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { localServerPorts } from "@t3tools/client-runtime/state/local-servers";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { LocalServerApp } from "@t3tools/contracts/preview";
import { part, plural, T, useGT, Var } from "gt-react";
import {
  ArrowUpRightIcon,
  CableIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  GlobeIcon,
  SquareIcon,
} from "lucide-react";
import { Fragment, type MouseEvent, type ReactNode, useId, useState } from "react";

import { cn, isMacPlatform } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { buildThreadRouteParams } from "~/threadRoutes";

import { ThreadDetailsControl } from "../chat/ThreadDetailsControl";
import { RelativeTime } from "../RelativeTime";
import { Button, InlineButton } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { PreviewFaviconIcon } from "./PreviewFaviconIcon";
import type { LocalServerActions } from "./useLocalServerActions";

/** `panel` is the Browser panel's roomy list, `details` the narrow thread details card. */
export type LocalServerDensity = "panel" | "details";

/** Most ports a row lists unasked. A test suite can start dozens of servers at once. */
const MAX_UNFOLDED_PORTS = 8;

/** One started app: opens its main port, shows its other ports, and stops all of it. */
export function LocalServerRow({
  app,
  actions,
  threadRef,
  density,
  showThread = false,
}: {
  readonly app: LocalServerApp;
  readonly actions: LocalServerActions;
  readonly threadRef: ScopedThreadRef;
  readonly density: LocalServerDensity;
  /** Names the thread and the app's age, for rows outside their thread's group. */
  readonly showThread?: boolean;
}) {
  const gt = useGT();
  const metaId = useId();
  const portsId = useId();
  const compact = density === "details";
  const { name, mainPort, owner, url } = app;
  const [toggledPorts, setToggledPorts] = useState<boolean | null>(null);
  const ports = localServerPorts(app);
  const morePorts = app.otherPorts.length;
  const address =
    mainPort !== null ? `localhost:${mainPort}` : url !== null ? new URL(url).host : null;
  const detail = app.nameSource === "folder" ? app.folder : app.processName;
  const forward = mainPort === null ? undefined : actions.forwardOf(mainPort);
  // A forward stays visible: it holds a port on this machine.
  const showsPorts =
    toggledPorts ??
    ((mainPort === null && url === null && morePorts <= MAX_UNFOLDED_PORTS) ||
      app.otherPorts.some((port) => actions.forwardOf(port) !== undefined));
  const canStop = actions.canStop(app);
  const stopping = actions.isStopping(app);
  const externalClickLabel = isMacPlatform(navigator.platform) ? "⌘-click" : "Ctrl-click";

  const open = (event: MouseEvent<HTMLElement>, port?: number) => {
    if (event.button > 1) return;
    // Like links: modified and middle clicks go to the system browser.
    const external = event.metaKey || event.ctrlKey || event.button === 1;
    if (external) event.preventDefault();
    if (port === undefined && url === null) setToggledPorts(!showsPorts);
    else void actions.open(app, { external, port });
  };

  const meta: Array<readonly [string, ReactNode]> = [];
  if (forward) {
    meta.push([
      "forward",
      gt({
        context: "a remote dev server reachable on this machine's port",
      })`Forwarded to :${{ port: forward.localPort }}`,
    ]);
  }
  meta.push([
    "address",
    address ??
      gt({ context: "none of a dev server's ports is known to be its page" })`Main port unknown`,
  ]);
  if (detail !== null && detail !== name) meta.push(["detail", <bdi key="detail">{detail}</bdi>]);
  if (owner?.startedBy) {
    const { kind, title } = owner.startedBy;
    meta.push([
      "startedBy",
      kind === "side-chat" ? (
        <T key="startedBy">
          started by side chat{" "}
          <bdi>
            <Var>{title}</Var>
          </bdi>
        </T>
      ) : (
        <T key="startedBy">
          started by subagent{" "}
          <bdi>
            <Var>{title}</Var>
          </bdi>
        </T>
      ),
    ]);
  }
  if (showThread && owner?.threadTitle) {
    meta.push(["thread", <bdi key="thread">{owner.threadTitle}</bdi>]);
  }
  if (showThread && app.startedAt !== null) {
    meta.push(["age", <RelativeTime key="age" timestamp={app.startedAt} />]);
  }

  return (
    <div className={cn("group relative", compact && "rounded-lg")}>
      <Tooltip>
        <TooltipTrigger
          delay={200}
          render={
            <button
              type="button"
              aria-label={gt`Open ${{ name }}`}
              aria-describedby={metaId}
              disabled={!actions.canOpen}
              onClick={open}
              onAuxClick={open}
              className={cn(
                "absolute inset-0 hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none",
                compact && "rounded-lg",
              )}
            />
          }
        />
        <TooltipPopup side={compact ? "left" : "top"}>
          {url === null ? (
            <T>Show its ports</T>
          ) : (
            <T>
              Open in the browser panel. <Var>{externalClickLabel}</Var> for your browser.
            </T>
          )}
        </TooltipPopup>
      </Tooltip>
      <div
        className={cn(
          "pointer-events-none relative flex items-center",
          compact ? "gap-2.5 px-2.5 py-1.5" : "gap-3 px-3 py-2.5",
        )}
      >
        {compact || url === null ? (
          <GlobeIcon
            aria-hidden
            className={cn("size-4 shrink-0 text-muted-foreground", !compact && "mx-1.5")}
          />
        ) : (
          <PreviewFaviconIcon threadRef={threadRef} url={url} />
        )}
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span
            dir={textDirection(name)}
            className={cn(
              "truncate text-sm font-medium",
              compact ? "leading-4 text-foreground/85" : "text-foreground",
            )}
          >
            {name}
          </span>
          <span
            className={cn(
              "wrap-anywhere text-muted-foreground",
              compact ? "text-2xs leading-4" : "text-xs",
            )}
          >
            <span id={metaId}>
              {meta.map(([key, text], index) => (
                <Fragment key={key}>
                  {index > 0 ? " · " : null}
                  {text}
                </Fragment>
              ))}
            </span>
            {morePorts > 0 ? (
              <>
                {" · "}
                <span className="pointer-events-auto">
                  <InlineButton
                    tone="muted"
                    aria-expanded={showsPorts}
                    aria-controls={portsId}
                    onClick={() => setToggledPorts(!showsPorts)}
                  >
                    {mainPort === null
                      ? gt`${plural(
                          { count: ports.length },
                          {
                            one: part`${{ count: ports.length }} port`,
                            other: part`${{ count: ports.length }} ports`,
                          },
                        )}`
                      : gt`${plural(
                          { count: morePorts },
                          {
                            one: part`${{ count: morePorts }} more port`,
                            other: part`${{ count: morePorts }} more ports`,
                          },
                        )}`}
                    {showsPorts ? (
                      <ChevronDownIcon aria-hidden className="size-3" />
                    ) : (
                      <ChevronRightIcon aria-hidden className="size-3" />
                    )}
                  </InlineButton>
                </span>
              </>
            ) : null}
          </span>
          {showsPorts && morePorts > 0 ? (
            <span
              id={portsId}
              data-thread-details-server-overflow
              className="pointer-events-auto flex flex-wrap gap-1 pt-1"
            >
              {app.otherPorts.map((port) => (
                <span key={port} className="inline-flex items-center">
                  <Button
                    size="micro"
                    variant="outline"
                    aria-label={gt`Open localhost:${{ port }}`}
                    disabled={!actions.canOpen}
                    onClick={(event) => open(event, port)}
                    onAuxClick={(event) => open(event, port)}
                  >
                    {port}
                  </Button>
                  {actions.canForward ? (
                    <ForwardButton
                      port={port}
                      actions={actions}
                      onToggle={() => setToggledPorts(true)}
                    />
                  ) : null}
                </span>
              ))}
            </span>
          ) : null}
        </div>
        <div
          className={cn(
            "pointer-events-auto flex shrink-0 items-center gap-0.5",
            // A forward stays visible: it holds a port on this machine.
            compact &&
              !forward &&
              !stopping &&
              "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 pointer-coarse:opacity-100 [@media(hover:none)]:opacity-100",
          )}
        >
          {showThread && owner?.canOpenThread ? (
            <GoToThreadButton
              threadRef={scopeThreadRef(threadRef.environmentId, owner.threadId)}
              iconOnly
            />
          ) : null}
          {actions.canForward && mainPort !== null ? (
            <ForwardButton port={mainPort} actions={actions} />
          ) : null}
          {!canStop ? null : compact ? (
            <SharedTooltipTrigger
              render={
                <ThreadDetailsControl
                  size="icon-xs"
                  variant="ghost"
                  part="icon"
                  tone="destructive"
                  aria-label={gt`Stop ${{ name }}`}
                  disabled={stopping}
                  onClick={() => void actions.stop(app)}
                />
              }
              label={<T>Stop server</T>}
              side="left"
            >
              {stopping ? (
                <Spinner aria-hidden size="xs" />
              ) : (
                <SquareIcon aria-hidden className="size-3 fill-current" />
              )}
            </SharedTooltipTrigger>
          ) : (
            <Button
              size="xs"
              variant="outline"
              aria-label={gt`Stop ${{ name }}`}
              disabled={stopping}
              onClick={() => void actions.stop(app)}
            >
              {stopping ? <Spinner aria-hidden size="xs" /> : null}
              {gt({ context: "verb, ends a running dev server" })`Stop`}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

function ForwardButton({
  port,
  actions,
  onToggle,
}: {
  readonly port: number;
  readonly actions: LocalServerActions;
  readonly onToggle?: () => void;
}) {
  const gt = useGT();
  const forward = actions.forwardOf(port);
  return (
    <SharedTooltipTrigger
      render={
        <ThreadDetailsControl
          size="icon-xs"
          variant="ghost"
          part="icon"
          aria-pressed={forward !== undefined}
          aria-label={
            forward
              ? gt`Stop forwarding localhost:${{ port: port }}`
              : gt`Forward localhost:${{ port: port }} to this machine`
          }
          disabled={actions.forwardingPort !== null}
          onClick={() => {
            onToggle?.();
            void actions.toggleForward(port);
          }}
        />
      }
      label={
        forward ? (
          <T>
            Forwarded to localhost:<Var>{forward.localPort}</Var> on this machine. Click to stop.
          </T>
        ) : (
          <T>Forward to this machine, for any app here</T>
        )
      }
      side="left"
    >
      {actions.forwardingPort === port ? (
        <Spinner aria-hidden size="xs" />
      ) : (
        <CableIcon aria-hidden className={cn("size-3.5", forward && "text-primary")} />
      )}
    </SharedTooltipTrigger>
  );
}

export function GoToThreadButton({
  threadRef,
  iconOnly = false,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly iconOnly?: boolean;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const goToThread = () =>
    void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(threadRef) });
  if (!iconOnly) {
    return (
      <Button size="xs" variant="outline" onClick={goToThread}>
        <T>Go to thread</T>
      </Button>
    );
  }
  return (
    <SharedTooltipTrigger
      render={
        <Button
          size="icon-xs"
          variant="ghost-muted"
          aria-label={gt`Go to thread`}
          onClick={goToThread}
        />
      }
      label={<T>Go to thread</T>}
      side="left"
    >
      <ArrowUpRightIcon aria-hidden />
    </SharedTooltipTrigger>
  );
}
