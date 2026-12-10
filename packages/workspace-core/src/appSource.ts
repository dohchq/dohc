import { APP_PUBLISH_VERSION } from "@dohc/workspace-contracts/file-version";

export interface AppSourceOptions {
  title: string;
  appRoot?: string;
}

export interface AppSourceFile {
  path: string;
  content: string;
}

export function generateAppSource({ title }: AppSourceOptions): AppSourceFile[] {
  return [
    {
      path: "app.publish.json",
      content: `${JSON.stringify({ version: APP_PUBLISH_VERSION, entryPath: "src/App.tsx" }, null, 2)}\n`,
    },
    {
      path: "src/App.tsx",
      content: `import { createRoot } from "react-dom/client";
import "./styles.css";

function App() {
  return (
    <main>
      <h1>{${JSON.stringify(title)}}</h1>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
`,
    },
    {
      path: "src/styles.css",
      content: `:root {
  color-scheme: light dark;
}

body {
  margin: 0;
}

main {
  padding: 24px;
}

h1 {
  margin: 0;
}
`,
    },
  ];
}

/** An app's name when its dohc.json sets no title: its folder's name, as written. */
export function appTitleFromRoot(root: string): string {
  return root.split("/").pop() || "App";
}

/**
 * A new app's folder and name. The folder keeps to the characters an app's
 * source path may hold; the name, in its dohc.json, is the one people see and change.
 */
export function newApp(occupied: Iterable<string>): { root: string; title: string } {
  const taken = new Set([...occupied].map((path) => path.toLowerCase()));
  for (let index = 1; ; index += 1) {
    const root = index === 1 ? "new-app" : `new-app-${index}`;
    if (!taken.has(root)) return { root, title: index === 1 ? "New app" : `New app ${index}` };
  }
}

export type NewAppFolder = "missing" | "file" | { entryCount: number };

export type NewAppPlan =
  | { ok: true; appRoot: string; files: AppSourceFile[] }
  | { ok: false; reason: string };

export function planNewApp(input: {
  appRoot: string;
  folder: NewAppFolder;
  title?: string | undefined;
}): NewAppPlan {
  const { appRoot, folder } = input;
  if (!appRoot) return { ok: false, reason: "appRoot must name a folder" };
  if (folder === "file") return { ok: false, reason: `appRoot is not a directory: ${appRoot}` };
  if (folder !== "missing" && folder.entryCount > 0) {
    return { ok: false, reason: `app folder already exists and is not empty: ${appRoot}` };
  }
  const named = input.title?.trim();
  const title = named || appTitleFromRoot(appRoot);
  const config = named
    ? [{ path: "dohc.json", content: `${JSON.stringify({ title: named }, null, 2)}\n` }]
    : [];
  return {
    ok: true,
    appRoot,
    files: [...config, ...generateAppSource({ title })].map((file) => ({
      ...file,
      path: `${appRoot}/${file.path}`,
    })),
  };
}
