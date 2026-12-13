import { useEffect } from "react";
import {
  admitCollectionChanges,
  openCollectionChangeShell,
} from "../../desktop/src/renderer/collectionChangeShells";
import { TransactionalCollectionPage } from "../../desktop/src/renderer/TransactionalCollectionPage";
import type { TransactionalInvoke } from "../../desktop/src/renderer/TransactionalCollectionPage";
import type { DemoCollection } from "./demoCollection";
import { invokeDemoCollection } from "./demoStore";
import calendarCss from "./demoCalendar.css?inline";

function ensureCalendarCssInShadow() {
  const host = document.getElementById("desktop-demo");
  const shadow = host?.shadowRoot;
  if (!shadow || shadow.querySelector("style[data-demo-calendar-css]")) return;
  const style = document.createElement("style");
  style.dataset.demoCalendarCss = "";
  style.textContent = calendarCss;
  shadow.prepend(style);
}

export default function DemoCollectionView(props: {
  workspaceId: string;
  collection: DemoCollection;
  recordsChanged: number;
  onReportShellFailure: (args: {
    message: string;
    cause?: unknown;
    retry?: (() => void) | null;
    identity?: string;
    quiet?: boolean;
    onDismiss?: () => void;
    tone?: "success" | "warning";
  }) => void;
  onSettled: (identity: string) => void;
  confirmDelete: (row: { id: string | number }) => Promise<boolean>;
}) {
  const { workspaceId, collection, onReportShellFailure, onSettled } = props;

  useEffect(() => {
    ensureCalendarCssInShadow();
  }, []);

  useEffect(() => {
    const close = openCollectionChangeShell(workspaceId, {
      onError: (fallback, error, retry, identity, quiet, onDismiss) =>
        onReportShellFailure({
          message: fallback,
          cause: error,
          retry,
          ...(identity !== undefined ? { identity } : {}),
          ...(quiet ? { quiet } : {}),
          ...(onDismiss ? { onDismiss } : {}),
        }),
      onSettled,
      onNotice: (message) => onReportShellFailure({ tone: "success", message }),
    });
    const end = admitCollectionChanges(workspaceId);
    return () => {
      end();
      close();
    };
  }, [onReportShellFailure, onSettled, workspaceId]);

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-demo-collection={collection.path}>
      <TransactionalCollectionPage
        key={collection.path}
        workspaceId={workspaceId}
        dataset={collection.description}
        tableId={collection.tableId}
        invoke={async (request: TransactionalInvoke) =>
          invokeDemoCollection(collection.path, request.operationId, request.input)
        }
        recordsChanged={props.recordsChanged}
        onError={(fallback, error, retry, identity) =>
          onReportShellFailure({
            message: fallback,
            cause: error,
            retry,
            ...(identity !== undefined ? { identity } : {}),
          })
        }
        onSettled={onSettled}
        onNotice={(message) => onReportShellFailure({ tone: "success", message })}
        confirmDelete={props.confirmDelete}
      />
    </div>
  );
}
