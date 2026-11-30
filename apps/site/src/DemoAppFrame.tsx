import { useEffect, useRef } from "react";
import { attachAppCollectionBroker } from "../../../packages/app-browser/src/broker";
import type { TransactionalInvoke } from "../../desktop/src/renderer/TransactionalCollectionPage";
import { loadDemoAppBundle } from "./demoAppBundles";
import { demoAppDatasets, type DemoApp } from "./demoApps";
import { demoCollectionAt } from "./demoCollection";
import { getDemoState, invokeDemoCollection, subscribeDemo } from "./demoStore";

function refusal(code: string, message: string): Response {
  return new Response(JSON.stringify({ code, message }), {
    headers: { "content-type": "application/json", "x-dohc-app-refusal": "1" },
  });
}

/**
 * Answers one request from an app frame, as the desktop's app host does: an
 * app reaches only the Collections and operations its manifest names.
 */
export async function answerDemoApp(app: DemoApp, body: unknown): Promise<Response> {
  const request = body as {
    op?: unknown;
    dataset?: unknown;
    operation?: unknown;
    input?: unknown;
    idempotencyKey?: unknown;
    readOnly?: unknown;
  };
  if (request.op !== "backend.invoke") return new Response(null, { status: 404 });
  const use = demoAppDatasets(app).find((each) => each.alias === (request.dataset ?? ""));
  const operation =
    use && typeof request.operation === "string" && use.operations.includes(request.operation)
      ? demoCollectionAt(use.datasetPath).description.operations.find(
          (each) => each.name === request.operation,
        )
      : undefined;
  if (!use || !operation) return new Response(null, { status: 404 });
  if (request.readOnly === true && operation.kind !== "read")
    return refusal("read_only", "This request can only read.");
  try {
    const reply = invokeDemoCollection(
      use.datasetPath,
      operation.operationId,
      (request.input ?? null) as TransactionalInvoke["input"],
      { app: app.title, receipt: `${app.root}:${String(request.idempotencyKey)}` },
    );
    return new Response(JSON.stringify(reply), { headers: { "content-type": "application/json" } });
  } catch (error) {
    return refusal("refused", error instanceof Error ? error.message : "The app's change failed.");
  }
}

function appHtml(bundle: { script: string; style: string }, theme: "light" | "dark"): string {
  // A script's text cannot close its own element.
  const script = bundle.script.replace(/<\/script/gi, "<\\/script");
  // The desktop gives an app the viewer's theme as prefers-color-scheme. A
  // browser frame reports the visitor's system setting instead, so the demo
  // answers the app's color-scheme queries with the demo's theme.
  const style = bundle.style
    .replace(/<\/style/gi, "<\\/style")
    .replace(/\(\s*prefers-color-scheme\s*:\s*(dark|light)\s*\)/g, (_, scheme: string) =>
      scheme === theme ? "(min-width:0px)" : "(not (min-width:0px))",
    );
  return `<!doctype html><html><head><meta charset="utf-8"><style>${style}</style></head><body><div id="root"></div><script>${script}</script></body></html>`;
}

/** Runs a demo app in a sandboxed frame, connected to the Collections it uses. */
export function DemoAppFrame(props: {
  app: DemoApp;
  theme: "light" | "dark";
  hidden: boolean;
  onError: (message: string, cause: unknown, retry: () => void) => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLIFrameElement | null>(null);
  const onError = useRef(props.onError);
  onError.current = props.onError;
  const { app, theme } = props;

  useEffect(() => {
    const lifetime = new AbortController();
    let unsubscribe = () => {};
    const start = () => {
      loadDemoAppBundle(app.root).then(
        (bundle) => {
          const parent = host.current;
          if (lifetime.signal.aborted || !parent) return;
          const element = document.createElement("iframe");
          element.title = app.title;
          element.setAttribute("sandbox", "allow-scripts allow-forms");
          element.className = "demo-app min-h-0 flex-1 border-0 bg-bg";
          element.style.colorScheme = theme;
          parent.append(element);
          frame.current = element;
          // The broker listens before the app loads, so its first message lands.
          const broker = attachAppCollectionBroker(
            element,
            (body) => answerDemoApp(app, body),
            lifetime.signal,
          );
          const uses = demoAppDatasets(app);
          const seen = new Map(
            uses.map((use) => [use.datasetPath, getDemoState().revisions[use.datasetPath]]),
          );
          unsubscribe = subscribeDemo(() => {
            for (const use of uses) {
              const revision = getDemoState().revisions[use.datasetPath] ?? 1;
              if (seen.get(use.datasetPath) === revision) continue;
              seen.set(use.datasetPath, revision);
              broker.notifyDatasetChanged(use.alias, revision);
            }
          });
          element.srcdoc = appHtml(bundle, theme);
        },
        (cause: unknown) => {
          if (!lifetime.signal.aborted)
            onError.current(`Couldn't open ${app.title}.`, cause, start);
        },
      );
    };
    start();
    return () => {
      lifetime.abort();
      unsubscribe();
      frame.current?.remove();
      frame.current = null;
    };
  }, [app, theme]);

  return <div ref={host} hidden={props.hidden} className="flex min-h-0 flex-1 flex-col" />;
}
