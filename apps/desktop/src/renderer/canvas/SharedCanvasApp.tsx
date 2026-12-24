import { useLayoutEffect, useRef, useState } from "react";
import type { AppViewResult } from "../../ipc/bridgeContract";
import { bridge } from "../bridge";
import { ipcErrorMessage } from "../ipcError";
import { SecondaryButton } from "../ui/controls";
import { readColorScheme } from "../useColorScheme";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import { useSeenWidget } from "./seen";
import { SeenGone } from "./seenFile";
import { WidgetActions } from "./WidgetSettings";

type Target = { workspaceId: string; placementId: string; reference: string };
type Opened = Extract<AppViewResult, { kind: "opened" }>;

// A Library widget can be usable here even when its source is private.
export function SharedCanvasApp({
  workspaceId,
  placementId,
  reference,
  revision,
  knownApp,
  mark,
}: Target & {
  revision: number;
  knownApp: boolean;
  mark(id: string, reference: string | null): void;
}) {
  const check = useWorkspaceQuery(useWorkspaceSession(), {
    key: `shared-app:${reference}`,
    manual: true,
    load: async () => {
      const result = await bridge().appView({ action: "inspectReceived", workspaceId, reference });
      if (result.kind !== "received") throw Error("Could not check this widget.");
      return result.publicationId;
    },
  });
  const retry = check.retry;
  useLayoutEffect(() => void retry(), [retry, revision]);
  const id = check.error ? null : check.value;
  useLayoutEffect(() => {
    if (!id) return;
    mark(placementId, reference);
    return () => mark(placementId, null);
  }, [mark, placementId, reference, id]);
  if (id)
    return (
      <AppSession
        key={id}
        workspaceId={workspaceId}
        reference={reference}
        placementId={placementId}
        publicationId={id}
        retry={retry}
      />
    );
  return (
    <div className="cv-empty px-4">
      {check.error ? (
        <>
          <p>Couldn’t check access to this widget.</p>
          <SecondaryButton size="compact" onClick={() => void retry()}>
            Try again
          </SecondaryButton>
        </>
      ) : check.pending ? (
        <p role="status">Checking access…</p>
      ) : (
        <>
          <SeenGone />
          <p>
            {knownApp
              ? "This app isn’t available in this share."
              : "This item isn't part of this share."}
          </p>
        </>
      )}
    </div>
  );
}

function AppSession({
  workspaceId,
  placementId,
  reference,
  publicationId,
  retry,
}: Target & { publicationId: string; retry(): Promise<void> }) {
  const [viewId, setViewId] = useState<string | null>(null);
  const [opened, setOpened] = useState<Opened | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const seen = useSeenWidget();
  const seenRef = useRef(seen);
  seenRef.current = seen;
  useLayoutEffect(() => {
    if (!viewId) return;
    let active = true;
    const end = (message: string) => {
      if (!active) return;
      active = false;
      setViewId(null);
      setOpened(null);
      setProblem(message);
      void retry();
    };
    const unsubscribe = bridge().onAppViewEvent((event) => {
      if (event.viewId !== viewId) return;
      if (event.kind === "approval-ended" || event.kind === "session-ended")
        end("This app session ended.");
      else if (event.kind === "app-crashed") end(event.message);
      else if (event.kind === "app-data") seenRef.current?.app(event.data);
    });
    void bridge()
      .appView({
        action: "openReceived",
        workspaceId,
        viewId,
        reference,
        publicationId,
        canvasPlacementId: placementId,
        colorScheme: readColorScheme(),
      })
      .then(
        (result) => {
          if (!active) return;
          if (result.kind === "opened") setOpened(result);
          else end("This app changed. Open it again.");
        },
        (error: unknown) => end(ipcErrorMessage(error, "Couldn’t open this app.")),
      );
    return () => {
      active = false;
      unsubscribe();
      void bridge()
        .appView({ action: "close", workspaceId, viewId })
        .catch(() => {});
    };
  }, [workspaceId, placementId, reference, publicationId, viewId, retry]);

  if (!opened || opened.viewId !== viewId)
    return (
      <div className="cv-empty px-4">
        <p>
          {problem ?? "This app can use shared list actions. It can’t connect to the internet."}
        </p>
        <SecondaryButton
          size="compact"
          disabled={!!viewId}
          onClick={() => {
            setProblem(null);
            setViewId(crypto.randomUUID());
          }}
        >
          {viewId ? "Opening…" : "Open app"}
        </SecondaryButton>
      </div>
    );
  return (
    <>
      <webview
        className="min-h-0 flex-1 bg-bg"
        data-cv-view={viewId}
        src={opened.url}
        partition={opened.partition}
      />
      <WidgetActions
        items={[
          {
            id: "app-close",
            label: "Close app",
            onSelect: () => {
              setViewId(null);
              setOpened(null);
            },
          },
        ]}
      />
    </>
  );
}
