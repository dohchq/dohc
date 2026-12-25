import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { APP_PUBLISH_VERSION } from "@dohc/workspace-contracts/file-version";
import { TYPES_CONFIG } from "./appTypes";

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

/**
 * A small working app: a page, one table, and one action of its own. `appRoot` is its path from the workspace folder,
 * which dohc-dev finds by itself unless it `needsRoot`.
 */
export function newAppFiles(appRoot: string, needsRoot: boolean): Record<string, string> {
  const name = basename(appRoot);
  const root = appRoot.replace(/[^/]+/g, "..");
  const command = needsRoot ? `dohc-dev --root ${root}` : "dohc-dev";
  return {
    "app.publish.json": json({
      version: APP_PUBLISH_VERSION,
      entryPath: "src/App.tsx",
      dataset: {
        kind: "dataset",
        datasetPath: `${appRoot}/dataset.json`,
        operations: ["listTasks", "addTask", "editTask", "deleteTask", "clearDone"],
        fieldNames: true,
      },
    }),
    "dataset.json": json({
      formatVersion: 2,
      datasetId: randomUUID(),
      name,
      schemaPath: "schema.sql",
      operationsPath: "backend.ts",
      tables: [
        {
          name: "Tasks",
          sqlName: "tasks",
          primaryKey: "id",
          fields: [
            {
              name: "ID",
              sqlColumn: "id",
              type: "text",
              required: true,
              unique: true,
              generated: "record-id",
            },
            { name: "Title", sqlColumn: "title", type: "text", required: true },
            {
              name: "Done",
              sqlColumn: "done",
              type: "checkbox",
              required: true,
              default: false,
            },
          ],
        },
      ],
      operations: [
        operation("listTasks", "List tasks", "read", ["id", "title", "done"]),
        operation("addTask", "Add a task", "create", ["title"]),
        operation("editTask", "Change a task", "edit", ["title", "done"]),
        operation("deleteTask", "Delete a task", "delete", []),
        operation("clearDone", "Clear finished tasks", "action", []),
      ],
    }),
    "schema.sql": `CREATE TABLE tasks (
  id TEXT PRIMARY KEY NOT NULL,
  title TEXT NOT NULL,
  done INTEGER NOT NULL DEFAULT 0 CHECK (done IN (0, 1)),
  _record_version INTEGER NOT NULL DEFAULT 1
) STRICT;
`,
    "backend.ts": `// dohc writes listTasks, addTask, editTask and deleteTask from dataset.json.
// Write only what they can't do here. Each operation is one transaction.
globalThis.operations = {
  clearDone(ctx) {
    const { changes } = ctx.db.execute("DELETE FROM tasks WHERE done = 1");
    return { cleared: changes };
  },
};
`,
    "src/App.tsx": `import { useState, type FormEvent } from "react";
import { createRoot } from "react-dom/client";
import { AppProvider, useDatasetMutation, useDatasetPages } from "dohc/app";
import "./styles.css";

interface Task {
  id: string;
  version: number;
  values: { Title: string; Done: boolean };
}

function Tasks() {
  // Reads again by itself when anyone changes the records.
  const list = useDatasetPages<{ rows: Task[] }>("listTasks", {
    sort: { field: "Title", direction: "asc" },
  });
  const add = useDatasetMutation("addTask");
  const edit = useDatasetMutation("editTask");
  const remove = useDatasetMutation("deleteTask");
  const clear = useDatasetMutation<object, { cleared: number }>("clearDone");
  const [title, setTitle] = useState("");
  const tasks = list.data?.flatMap((page) => page.rows) ?? [];
  const error = [list, add, edit, remove, clear].find((call) => call.error)?.error;

  function submit(event: FormEvent) {
    event.preventDefault();
    // What someone types while it saves stays.
    const added = () => setTitle((now) => (now === title ? "" : now));
    add.mutate({ values: { Title: title } }).then(added, shown);
  }

  return (
    <main>
      <h1>{${JSON.stringify(name)}}</h1>
      <form onSubmit={submit}>
        <input
          aria-label="New task"
          placeholder="New task"
          required
          value={title}
          onChange={(event) => setTitle(event.target.value)}
        />
        <button disabled={add.pending}>Add</button>
      </form>
      {error ? <p role="alert">{error.message}</p> : null}
      {list.data && !tasks.length ? <p>No tasks yet.</p> : null}
      <ul>
        {tasks.map(({ id, version: expectedVersion, values }) => (
          <li key={id}>
            <label>
              <input
                type="checkbox"
                checked={values.Done}
                onChange={(event) =>
                  edit
                    .mutate({ id, expectedVersion, values: { Done: event.target.checked } })
                    .catch(shown)
                }
              />
              {values.Title}
            </label>
            <button
              aria-label={\`Delete \${values.Title}\`}
              onClick={() => remove.mutate({ id, expectedVersion }).catch(shown)}
            >
              Delete
            </button>
          </li>
        ))}
      </ul>
      {tasks.some((task) => task.values.Done) ? (
        <button onClick={() => clear.mutate({}).catch(shown)}>Clear finished</button>
      ) : null}
    </main>
  );
}

/** The hook that made the call has the error, and the page shows it. */
function shown() {}

createRoot(document.getElementById("root")!).render(
  <AppProvider>
    <Tasks />
  </AppProvider>,
);
`,
    "src/styles.css": `:root {
  color-scheme: light dark;
}

body {
  margin: 0;
}

main {
  max-width: 32rem;
  margin: 0 auto;
  padding: 24px;
}

form,
li,
label {
  display: flex;
  align-items: center;
  gap: 8px;
}

form input,
label {
  flex: 1;
}

ul {
  padding: 0;
}

li {
  padding: 4px 0;
}

button,
input {
  font: inherit;
}
`,
    "tsconfig.json": json({ extends: TYPES_CONFIG }),
    "README.md": `# ${name}

A [dohc](https://github.com/dohchq/dohc) app. Run it in this folder:

\`\`\`sh
${command}
${command} --check --call 'addTask={"values":{"Title":"Tea"}}' --call listTasks
\`\`\`

- \`dataset.json\` names the tables, fields and operations. \`schema.sql\` creates the tables.
- \`backend.ts\` holds the operations dohc doesn't write for you.
- \`src/\` is the page. It can import React and [dohc's own modules](https://github.com/dohchq/dohc/blob/main/docs/reference/app-kit.md).
- \`app.publish.json\` says which operations the page can call. Its paths start at \`${root}\`, the workspace folder.
- \`tsconfig.json\` gives your editor the types that \`dohc-dev\` writes to \`.dohc\` each time it starts.
`,
  };
}

function operation(name: string, label: string, kind: string, fields: readonly string[]) {
  return { name, label, table: "tasks", kind, access: "owner", fields };
}

/** Writes the app into a new or empty folder. */
export async function writeNewApp(
  folder: string,
  appRoot: string,
  needsRoot: boolean,
): Promise<void> {
  for (const [path, content] of Object.entries(newAppFiles(appRoot, needsRoot))) {
    const file = join(folder, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, content, { flag: "wx" });
  }
}
