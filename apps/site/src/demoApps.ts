import settleUpManifest from "./demo-apps/settle-up/app.publish.json?raw";
import settleUpSource from "./demo-apps/settle-up/main.tsx?raw";
import settleUpStyle from "./demo-apps/settle-up/style.css?raw";
import tripPlannerManifest from "./demo-apps/trip-planner/app.publish.json?raw";
import tripPlannerSource from "./demo-apps/trip-planner/main.tsx?raw";
import tripPlannerStyle from "./demo-apps/trip-planner/style.css?raw";

export type DemoAppBinding =
  | { kind: "dataset"; datasetPath: string; operations: string[] }
  | { kind: "datasets"; datasets: Record<string, { datasetPath: string; operations: string[] }> };

export type DemoApp = {
  root: string;
  title: string;
  icon?: string;
  summary?: string;
  entryPath: string;
  // The app's files as Explorer lists them, by workspace path.
  files: Readonly<Record<string, string>>;
  binding: DemoAppBinding;
};

type Manifest = {
  entryPath: string;
  dataset?: { datasetPath: string; operations: string[] };
  datasets?: Record<string, { datasetPath: string; operations: string[] }>;
};

function demoApp(
  root: string,
  title: string,
  meta: { icon?: string; summary?: string },
  files: Record<string, string>,
): DemoApp {
  const manifest = JSON.parse(files["app.publish.json"] ?? "{}") as Manifest;
  const binding: DemoAppBinding = manifest.datasets
    ? { kind: "datasets", datasets: manifest.datasets }
    : { kind: "dataset", ...manifest.dataset! };
  return {
    root,
    title,
    ...(meta.icon ? { icon: meta.icon } : {}),
    ...(meta.summary ? { summary: meta.summary } : {}),
    entryPath: `${root}/${manifest.entryPath}`,
    files: Object.fromEntries(
      Object.entries(files).map(([name, text]) => [`${root}/${name}`, text]),
    ),
    binding,
  };
}

export const DEMO_APPS: readonly DemoApp[] = [
  demoApp(
    "trip-planner",
    "Trip planner",
    { icon: "✈️", summary: "Day-by-day stops and bookings" },
    {
      "app.publish.json": tripPlannerManifest,
      "main.tsx": tripPlannerSource,
      "style.css": tripPlannerStyle,
    },
  ),
  demoApp(
    "settle-up",
    "Settle up",
    { icon: "🧾", summary: "Split shared trip expenses" },
    {
      "app.publish.json": settleUpManifest,
      "main.tsx": settleUpSource,
      "style.css": settleUpStyle,
    },
  ),
];

/** Each Collection an app may use: its alias ("" for a `dataset` app), path, and operations. */
export function demoAppDatasets(app: DemoApp) {
  return app.binding.kind === "dataset"
    ? [{ alias: "", datasetPath: app.binding.datasetPath, operations: app.binding.operations }]
    : Object.entries(app.binding.datasets).map(([alias, use]) => ({ alias, ...use }));
}
