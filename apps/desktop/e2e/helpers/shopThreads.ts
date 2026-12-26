import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { startFakeT3Code } from "../../src/testing/fakeT3Code";
import type { LaunchedDesktopApp } from "./desktopApp";
import type { TempWorkspace } from "./workspace";
type Server = Awaited<ReturnType<typeof startFakeT3Code>>;

export async function setupShop(workspace: TempWorkspace, t3: Server) {
  const folder = join(workspace.homeDir, ".t3", "userdata");
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "server-runtime.json"), JSON.stringify({ origin: t3.origin }));
  t3.tools.t3_project_list = () => ({
    projects: [{ id: "shop", title: "Shop" }],
    nextCursor: null,
  });
}

export async function connectShop(
  workspace: TempWorkspace,
  t3: Server,
  app: LaunchedDesktopApp["app"],
) {
  const token = await app.evaluate(({ safeStorage }) =>
    safeStorage.encryptString("token-1").toString("base64"),
  );
  await writeFile(
    join(workspace.homeDir, "dohc-t3-code.json"),
    JSON.stringify({
      version: 2,
      origin: t3.origin,
      expiresAtMs: Date.now() + 3600000,
      token,
      access: null,
    }),
  );
}

export function shippingQuestion(t3: Server, status: "running" | "waiting") {
  let asks = false;
  const thread = () => ({
    threadId: "design",
    title: "Review the launch",
    projectId: "shop",
    model: "Codex",
    activeRunId: asks ? "run" : null,
    latestRunId: "run",
    archived: false,
    settled: false,
    pendingRequestCount: asks ? 1 : 0,
    waitingForInput: asks,
    status: asks ? status : "completed",
    updatedAt: asks ? "2026-12-21T12:01:00Z" : "2026-12-21T12:00:00Z",
  });
  t3.tools.t3_thread_list = ({ statuses }) => ({
    threads: [thread()].filter(
      ({ status }) => !statuses || (statuses as string[]).includes(status),
    ),
    nextCursor: null,
  });
  t3.tools.t3_pending_request = ({ action }) => {
    if (action === "list") return { requestIds: asks ? ["shipping"] : [] };
    if (action === "read")
      return {
        requestId: "shipping",
        questions: [{ id: "where", header: "Shipping", question: "Which country?", options: [] }],
      };
    asks = false;
    return { status: "answered" };
  };
  t3.tools.t3_thread_read = ({ view }) => ({
    thread: thread(),
    recentRuns: [],
    items:
      status === "running" && view === "messages"
        ? [
            {
              itemId: "1",
              position: 1,
              createdBy: "agent",
              text: "The shop is ready for review.",
              textTruncated: false,
            },
          ]
        : [],
  });

  return () => {
    asks = true;
  };
}
