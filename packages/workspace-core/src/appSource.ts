import { APP_PUBLISH_VERSION } from "@dohc/workspace-contracts/file-version";

interface AppSourceFile {
  path: string;
  content: string;
}

function generateAppSource(title: string): AppSourceFile[] {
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
    files: [...config, ...generateAppSource(title)].map((file) => ({
      ...file,
      path: `${appRoot}/${file.path}`,
    })),
  };
}
