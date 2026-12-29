import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { isLocalServerOfThread, localServerKey } from "@t3tools/client-runtime/state/local-servers";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthPreviewOperateScope, AuthTerminalOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { LocalServerApp } from "@t3tools/contracts/preview";
import { isLoopbackHost } from "@t3tools/shared/preview";
import { part, plural, useGT, useMessages } from "gt-react";
import { useState } from "react";

import {
  resolveExternalServerUrl,
  sharesEnvironmentLoopback,
  tunnelsEnvironmentLoopback,
} from "~/browser/browserTargetResolver";
import { previewRuntimeFor } from "~/browser/previewRuntime";
import { isElectron } from "~/env";
import { readLocalApi } from "~/localApi";
import { readEnvironment } from "~/state/environments";
import {
  canForwardPorts,
  findPortForward,
  forwardedUrl,
  forwardPort,
  stopPortForward,
  useForwardLocality,
  usePortForwards,
} from "~/state/portForwards";
import { environmentPresentations } from "~/state/presentation";
import { previewEnvironment } from "~/state/preview";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";

import { stackedThreadToast, toastManager } from "../ui/toast";
import { openLocalServer } from "./openLocalServer";

export type LocalServerActions = ReturnType<typeof useLocalServerActions>;

const NO_KEYS: ReadonlyArray<string> = [];

/**
 * A named address, such as a Portless one, can mean nothing outside the environment's machine. Null
 * when no main port can stand in for it.
 */
function appUrl(app: LocalServerApp, reachesName: (host: string) => boolean): string | null {
  if (app.url === null) return null;
  const host = new URL(app.url).hostname;
  if (isLoopbackHost(host) || reachesName(host)) return app.url;
  return app.mainPort === null ? null : `http://localhost:${app.mainPort}`;
}

/** Opening, stopping and forwarding the environment's local servers from the open thread. */
export function useLocalServerActions(input: {
  readonly threadRef: ScopedThreadRef;
  /** Replaces opening a new browser tab. */
  readonly openInTab?: ((url: string) => void) | undefined;
}) {
  const { threadRef, openInTab } = input;
  const { environmentId, threadId } = threadRef;
  const m = useMessages();
  const gt = useGT();
  const canOpen = useEnvironmentScope(environmentId, AuthPreviewOperateScope);
  const mayStop = useAtomValue(previewEnvironment.stopLocalServer.permissionAtom(environmentId));
  const presentationAtom = environmentPresentations.presentationAtom(environmentId);
  const supportsStop = useAtomValue(
    presentationAtom,
    (presentation) => presentation?.serverConfig?.environment.capabilities.localServerStop === true,
  );
  const canForwardEnv = useAtomValue(
    presentationAtom,
    (presentation) =>
      presentation?.connection.phase === "connected" && canForwardPorts(presentation),
  );
  const forwards = usePortForwards();
  const forwardable = useEnvironmentScope(environmentId, AuthTerminalOperateScope) && canForwardEnv;
  const locality = useForwardLocality(forwardable ? environmentId : null);
  const openPreview = useAtomCommand(previewEnvironment.open, { reportFailure: false });
  const stopServer = useAtomCommand(previewEnvironment.stopLocalServer, {
    label: "thread server stop",
  });
  const [stoppingKeys, setStoppingKeys] = useState(NO_KEYS);
  const [forwardingPort, setForwardingPort] = useState<number | null>(null);

  const reportFailure = (title: string, error: unknown) => {
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title,
        description: thrownErrorMessage(error, m) ?? String(error),
      }),
    );
  };

  const reportUnreachable = (title: string) =>
    reportFailure(
      title,
      new Error(
        gt`Its address only works on the machine it runs on. Open one of its ports instead.`,
      ),
    );

  const openExternal = async (app: LocalServerApp, port: number | undefined) => {
    const target =
      port === undefined
        ? appUrl(app, () => locality === "local" || sharesEnvironmentLoopback(environmentId))
        : `http://localhost:${port}`;
    const remotePort = port ?? app.mainPort;
    if (target === null) return reportUnreachable(gt`Unable to open in browser`);
    // This machine's browser reaches another environment's loopback only through a forward.
    // Starting a forward runs the probe; only a confirmed local environment opens directly.
    const forwarding = forwardable && locality !== "local" && remotePort !== null;
    const url = forwarding
      ? await forwardPort(environmentId, remotePort, m).then(
          (forward) => forwardedUrl(forward, target),
          (error: unknown) => {
            reportFailure(gt`Could not forward port ${{ port: remotePort }}`, error);
            return null;
          },
        )
      : resolveExternalServerUrl(environmentId, target);
    if (url === null) return;
    // Without a forward, a remote environment's localhost would open this machine's instead.
    if (
      !forwarding &&
      locality !== "local" &&
      tunnelsEnvironmentLoopback(readEnvironment(environmentId)?.entry.target) &&
      isLoopbackHost(new URL(url).hostname)
    ) {
      reportFailure(
        gt`Unable to open in browser`,
        new Error(
          gt`localhost:${{ port: remotePort ?? new URL(url).port }} runs on another machine, and port forwarding isn't available for it right now.`,
        ),
      );
      return;
    }
    await readLocalApi()
      ?.shell.openExternal(url)
      .catch((error: unknown) => reportFailure(gt`Unable to open in browser`, error));
  };

  const open = async (
    app: LocalServerApp,
    options: { readonly external: boolean; readonly port: number | undefined },
  ) => {
    const { external, port } = options;
    if (external) return openExternal(app, port);
    const url =
      port === undefined
        ? appUrl(
            app,
            (host) =>
              previewRuntimeFor(environmentId) === "server" ||
              sharesEnvironmentLoopback(environmentId) ||
              // The desktop's tunnel carries these names too.
              (isElectron && host.endsWith(".localhost")),
          )
        : `http://localhost:${port}`;
    if (url === null) return reportUnreachable(gt`Unable to open preview`);
    if (openInTab) return openInTab(url);
    const result = await openLocalServer({ threadRef, url, openPreview });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      reportFailure(gt`Unable to open preview`, squashAtomCommandFailure(result));
    }
  };

  const stopNow = async (app: LocalServerApp) => {
    if (app.stop === null) return;
    const key = localServerKey(app);
    setStoppingKeys((keys) => [...keys, key]);
    const result = await stopServer({ environmentId, input: app.stop });
    setStoppingKeys((keys) => keys.filter((candidate) => candidate !== key));
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      reportFailure(gt`Could not stop ${{ name: app.name }}`, squashAtomCommandFailure(result));
    }
  };

  const confirmStop = async (message: string) =>
    (await readLocalApi()?.dialogs.confirm(message, { variant: "destructive" })) === true;

  const stop = async (app: LocalServerApp) => {
    const { name, owner } = app;
    const thread = owner?.threadTitle ?? null;
    if (
      !isLocalServerOfThread(app, threadId) &&
      !(await confirmStop(
        thread === null
          ? gt`Stop ${{ name }}? Another thread started it.`
          : gt`Stop ${{ name }}? The thread "${{ thread }}" started it.`,
      ))
    ) {
      return;
    }
    await stopNow(app);
  };

  const canStop = (app: LocalServerApp) => mayStop && supportsStop && app.stop !== null;

  /** Asks once for all of them. */
  const stopAll = async (apps: ReadonlyArray<LocalServerApp>) => {
    const count = apps.length;
    if (
      await confirmStop(
        gt`${plural(
          { count },
          {
            one: part`Stop ${{ count }} server left running by a settled thread?`,
            other: part`Stop all ${{ count }} servers left running by settled threads?`,
          },
        )}`,
      )
    ) {
      await Promise.all(apps.map(stopNow));
    }
  };

  const forwardOf = (port: number) => findPortForward(forwards, environmentId, port);

  const toggleForward = async (port: number) => {
    if (forwardingPort !== null) return;
    setForwardingPort(port);
    await (
      forwardOf(port) ? stopPortForward(environmentId, port) : forwardPort(environmentId, port, m)
    ).catch((error: unknown) => reportFailure(gt`Could not forward port ${{ port }}`, error));
    setForwardingPort(null);
  };

  return {
    canOpen,
    open,
    canStop,
    isStopping: (app: LocalServerApp) => stoppingKeys.includes(localServerKey(app)),
    stop,
    stopAll,
    canForward: locality === "remote",
    forwardOf,
    forwardingPort,
    toggleForward,
  };
}
