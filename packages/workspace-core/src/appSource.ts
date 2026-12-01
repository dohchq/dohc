export interface AppSourceOptions {
  title: string;
  appRoot?: string;
  withDohcJson?: boolean;
}

export interface AppSourceFile {
  path: string;
  content: string;
}

export function generateAppSource({ title }: AppSourceOptions): AppSourceFile[] {
  return [
    {
      path: "app.publish.json",
      content: `${JSON.stringify({ version: 1, entryPath: "src/App.tsx" }, null, 2)}\n`,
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

export function appTitleFromRoot(root: string): string {
  const name = root.split("/").pop() || "App";
  return name
    .replace(/[-_]+/g, " ")
    .replace(/\b\w/g, (letter) => letter.toUpperCase())
    .trim();
}

export function newAppRoot(occupied: Iterable<string>): string {
  const taken = new Set([...occupied].map((path) => path.toLowerCase()));
  for (let index = 1; ; index += 1) {
    const root = index === 1 ? "new-app" : `new-app-${index}`;
    if (!taken.has(root.toLowerCase())) return root;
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
  const title = input.title?.trim() || appTitleFromRoot(appRoot);
  return {
    ok: true,
    appRoot,
    files: generateAppSource({ title }).map((file) => ({
      ...file,
      path: `${appRoot}/${file.path}`,
    })),
  };
}
