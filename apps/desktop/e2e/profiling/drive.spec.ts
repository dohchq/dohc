import { expect, test, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { cpus, totalmem } from "node:os";
import { mintLocalhostCa } from "../../../../services/share-web/src/testing/localhostCa";
import { acquireProfilingSlot } from "../../../../tools/perf-profiling/admission.mjs";
import { percentile } from "../../../../tools/perf-profiling/compare-paired-benchmark.mjs";
import { resolveEngineBinary } from "../../src/testing/engineBinary";
import { desktopRoot, launchDesktopApp, type LaunchedDesktopApp } from "../helpers/desktopApp";
import { relayJson } from "../helpers/relayPeer";
import { startServerProxy } from "../helpers/selfHostOnboarding";
import { spawnSyncRelay } from "../helpers/syncRelay";
import {
  chooseJoinFolder,
  cleanupDesktopWorkspace,
  createCanvas,
  createSiblingWorkspaceDir,
  createTempWorkspace,
  openHomeFile,
  openWorkspaceFromFirstRun,
  placeCanvasFile,
  seedCloudCredentials,
  seedWorkspaceManifest,
  seedWorkspaceRegistry,
  waitForWorkspaceFile,
  waitForWorkspaceReady,
  type TempWorkspace,
} from "../helpers/workspace";
import { profileOutputDir, smokeMode, writeProfileArtifact } from "./harness";
import { published } from "./drivePublished";

// The prepared desktop uses an unpackaged build and a debug engine. These are diagnostic timings.
test.use({ trace: "off" });
const count = smokeMode() ? 1 : 20;
const workspaceId = "drive-profile";
const owner = "e2e-owner";
const editor = "e2e-editor";
const note = "Plan.md";
const anchor = "Bring the blue lanterns.";
const now = () => performance.now();
const intervals = [20];

async function signIn(
  temp: TempWorkspace,
  origin: string,
  userId: string,
  token = `test:${userId}`,
) {
  await seedCloudCredentials(temp, {
    serverUrl: origin,
    relayUrl: origin,
    userId,
    token,
    email: `${userId}@dohc.test`,
  });
}

async function fixture(rtt: number, cleanup: Array<() => Promise<void>>) {
  const temp = await createTempWorkspace();
  cleanup.push(temp.cleanup);
  const ca = await mintLocalhostCa(temp.baseDir);
  const env = {
    DOHC_TEST_SYNC_BACKOFF_MS: "",
    DOHC_TEST_SYNC_DEBOUNCE_MS: "",
    NODE_EXTRA_CA_CERTS: ca.caPath,
    DOHC_ENGINE_TEST_RELAY_CA_MODE: "1",
    DOHC_ENGINE_TEST_RELAY_CA_FILE: ca.caPath,
    DOHC_E2E_ALLOW_INSECURE_LOOPBACK_RELAY: "0",
  };
  const upload = { started: 0 };
  const proxy = await startServerProxy(ca, {
    delayMs: rtt / 2,
    refuse(method, path) {
      if (method === "POST" && path.split("?")[0] === `/sync/${workspaceId}/blobs/have`)
        upload.started ||= now();
      return false;
    },
  });
  cleanup.push(proxy.close);
  const relay = await spawnSyncRelay({
    compiledMain: join(desktopRoot, "../../services/sync-relay/dist/main.js"),
    dbPath: join(temp.baseDir, "relay", "relay.sqlite"),
    editLinks: {
      engineExecutable: resolveEngineBinary(),
      publicOrigin: proxy.origin,
      trustEnv: env,
    },
    linkBoundary: {
      linkKey: randomBytes(32).toString("base64url"),
      relayExchangeKey: randomBytes(32).toString("base64url"),
      publicViewerOrigin: proxy.origin,
    },
  });
  cleanup.push(relay.stop);
  proxy.routeRelayTo(relay.baseUrl);
  const other = await createSiblingWorkspaceDir(temp, "Other");
  await seedWorkspaceManifest(temp, workspaceId);
  await seedWorkspaceManifest(other, "other");
  await seedWorkspaceRegistry(temp, [
    { workspaceId, rootPath: temp.rootPath },
    { workspaceId: "other", rootPath: other.rootPath },
  ]);
  await signIn(temp, proxy.origin, owner);
  await writeFile(join(temp.rootPath, note), `# Plan\n\n${anchor}\n`);
  const desktop = await launchDesktopApp({ workspace: temp, env });
  cleanup.push(desktop.close);
  const { page } = desktop;
  await openWorkspaceFromFirstRun(page, temp);
  await page.evaluate(
    (workspaceId) => window.dohcDesktop!.cloudEnableSync({ workspaceId }),
    workspaceId,
  );
  await waitForWorkspaceFile(page, workspaceId, note);
  return { temp, desktop, page, proxy, env, relay, upload };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

const status = (page: Page) =>
  page.evaluate((workspaceId) => window.dohcDesktop!.getSyncStatus({ workspaceId }), workspaceId);

async function synced(page: Page) {
  await expect.poll(async () => (await status(page)).state).toBe("synced");
}

async function openShare(
  origin: string,
  env: Fixture["env"],
  code: string,
  use: (page: Page, start: number) => Promise<void>,
) {
  const workspace = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | undefined;
  try {
    await signIn(workspace, origin, editor);
    desktop = await launchDesktopApp({ workspace, env });
    const page = desktop.page;
    await page.getByTestId("first-run-open-share").click();
    await page.getByTestId("open-share-code").fill(code);
    const open = page.getByTestId("open-share-start");
    await expect(open).toBeEnabled();
    const start = now();
    await open.click();
    await use(page, start);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
}

async function share(page: Page, path: string, access: "view" | "edit") {
  return page.evaluate((input) => window.dohcDesktop!.createRelayShare(input), {
    workspaceId,
    recipientEmail: `${editor}@dohc.test`,
    paths: [path],
    access,
  });
}

type RecordTime = (action: string, start: number, end?: number) => void;
async function live({ page, env, proxy, temp }: Fixture, record: RecordTime) {
  await synced(page);
  const invitation = await share(page, note, "edit");
  await openHomeFile(page, note);
  await expect
    .poll(
      async () => {
        const listed = await page.evaluate(
          (id) => window.dohcDesktop!.listOwnerLiveDocuments({ workspaceId: id }),
          workspaceId,
        );
        return listed.documents.find((row) => row.path === note)?.status;
      },
      { timeout: 120_000 },
    )
    .toBe("ready");

  await openShare(proxy.origin, env, invitation.shareCode, async (recipient) => {
    const file = recipient
      .getByRole("navigation", { name: "Shared files" })
      .getByRole("button", { name: note, exact: true });
    await file.click();
    const source = recipient.getByTestId("markdown-editor");
    await expect(source).toBeEditable();
    await expect(page.getByTestId("markdown-editor")).toContainText(anchor);
    await source.click();
    const tokens: string[] = [];
    for (let i = 0; i <= count; i++) {
      const token = randomUUID();
      tokens.push(token);
      const start = now();
      await recipient.keyboard.insertText(token);
      await page.waitForFunction(
        (value) => {
          const node = document.querySelector<HTMLElement>('[data-testid="markdown-editor"]');
          return node?.offsetHeight && node.innerText.includes(value);
        },
        token,
        { timeout: 30000 },
      );
      if (i) record("live", start);
    }
    await expect
      .poll(async () => {
        const text = await readFile(join(temp.rootPath, note), "utf8").catch(() => "");
        return tokens.every((token) => text.split(token).length === 2);
      })
      .toBe(true);
  });
}

async function opens({ page, desktop, proxy, temp, env, relay }: Fixture, record: RecordTime) {
  const title = await createCanvas(page);
  const folder = `canvas-${await page.locator("[data-current-canvas]").getAttribute("data-current-canvas")}`;
  const path = `${folder}/Lanterns.md`;
  await writeFile(join(temp.rootPath, path), `# Lanterns\n\n${anchor}\n`);
  await waitForWorkspaceFile(page, workspaceId, path);
  const widget = await placeCanvasFile(page, path, title);
  await expect(widget).toContainText(anchor);
  const invitation = await share(page, folder, "view");
  const log = `/sync/shares/${encodeURIComponent(invitation.shareId)}/log?since=0&limit=500&includeReferences=true`;
  await expect
    .poll(async () => {
      const response = await relayJson(relay.baseUrl, `test:${editor}`, log);
      if (response.status !== 200) return response.status;
      const { ops, workReferences } = JSON.parse(response.body) as {
        ops: { payload: { path?: string; payloadAfterPath?: string } }[];
        workReferences?: unknown[];
      };
      const paths = ops.map(({ payload }) => payload.payloadAfterPath ?? payload.path);
      return (
        workReferences?.length &&
        paths.includes(path) &&
        paths.includes(`${folder}/canvas.dohc.json`)
      );
    })
    .toBe(true);
  const switchTo = async (label: string) => {
    await desktop.app.evaluate(({ Menu }, name) => {
      const recent = Menu.getApplicationMenu()
        ?.items.find((item) => item.label === "File")
        ?.submenu?.items.find((item) => item.label === "Open recent");
      const entry = recent?.submenu?.items.find((item) => item.label === name);
      if (!entry) throw Error("Missing recent workspace");
      entry.click();
    }, label);
    await page.waitForFunction(
      (name) => document.title === name && document.querySelector('main[data-ready="true"]'),
      label,
      { timeout: 60000 },
    );
  };
  for (let i = 0; i < count; i++) {
    await switchTo("Other");
    await expect(widget).toHaveCount(0);
    const start = now();
    await switchTo(basename(temp.rootPath));
    await visibleNote(page, '[data-testid="workspace-shell"][data-ready="true"]');
    record("home", start);
  }
  for (let i = 0; i < count; i++) {
    await openShare(proxy.origin, env, invitation.shareCode, async (recipient, start) => {
      await visibleNote(recipient, '[data-testid="shared-workspace-view"][data-ready="true"]');
      record("shared", start);
    });
  }
}

async function visibleNote(page: Page, shell: string) {
  await page.waitForFunction(
    ({ shell, anchor }) =>
      [...document.querySelectorAll<HTMLElement>(shell + " article")].some(
        (node) => node.offsetHeight && node.innerText.includes(anchor),
      ),
    { shell, anchor },
    { timeout: 60_000 },
  );
}

async function files({ page, proxy, temp, env, upload }: Fixture, record: RecordTime) {
  const second = await createTempWorkspace();
  let peer: LaunchedDesktopApp | undefined;
  try {
    await synced(page);
    // Its own sign-in, like a real second computer.
    await signIn(second, proxy.origin, owner, `test-session:second:${owner}`);
    peer = await launchDesktopApp({ workspace: second, env });
    const right = peer.page;
    await right.getByTestId("first-run-join-synced").click();
    await right.getByRole("button", { name: "Use a workspace code" }).click();
    await right.getByTestId("join-sync-code").fill(`dohc-sync:${workspaceId}:${proxy.origin}`);
    await chooseJoinFolder(right);
    await right.getByTestId("join-workspace-start").click();
    await waitForWorkspaceReady(right);
    await waitForWorkspaceFile(right, workspaceId, note);
    for (const action of ["file", "resume"]) {
      for (let i = 0; i < count; i++) {
        await Promise.all([synced(page), synced(right)]);
        const path = `${action}-${i}.txt`;
        const data = randomUUID().padEnd(4096, ".");
        const read = () =>
          readFile(join(second.rootPath, path), "utf8").catch((error) => {
            if (error.code === "ENOENT") return null;
            throw error;
          });
        const refused = proxy.outageState().refusedRequests;
        upload.started = 0;
        let start = now();
        if (action === "resume") proxy.pause();
        await writeFile(join(temp.rootPath, path), data);
        if (action === "resume") {
          // Closing a held connection can fail a pass before the proxy has rejected a request.
          let attempts = 0;
          await expect
            .poll(
              async () => {
                const state = await status(page);
                attempts = state.syncFailure?.attempts ?? 0;
                return (
                  state.pendingChangeCount > 0 &&
                  proxy.outageState().refusedRequests > refused &&
                  attempts > 0
                );
              },
              { intervals, timeout: 10_000 },
            )
            .toBe(true);
          console.log("failed passes before restore", attempts);
          expect(await read()).toBeNull();
          record("outage", start);
          start = now();
          proxy.resume();
        }
        await expect.poll(read, { intervals }).toBe(data);
        const end = now();
        record(action, start, end);
        expect(upload.started).toBeGreaterThan(start);
        // Total minus transfer includes retry, setup and the outbound delay to the first blob check.
        record(`${action}Transfer`, upload.started, end);
      }
    }
  } finally {
    proxy.resume();
    await cleanupDesktopWorkspace(peer, second);
  }
}

// A fixed long-haul RTT in both client directions, without loss, jitter, or DNS delay.
for (const rtt of [0, 220]) {
  for (const [journey, run, targets] of [
    ["opens", opens, { home: 1000, shared: 2000 }],
    ["files", files, { file: 3000, resume: 5000 }],
    ["live", live, { live: 500 }],
    ["published", published, { published: 2000 }],
  ] as const) {
    test(`Drive ${journey} ${rtt ? "simulated 220 ms RTT" : "loopback"}`, async () => {
      profileOutputDir();
      const head = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
      const slot = acquireProfilingSlot();
      const cleanup: Array<() => Promise<void>> = [];
      const samples: Record<string, number[]> = {};
      const record: RecordTime = (action, start, end = now()) => {
        const elapsed = end - start;
        slot.signal.throwIfAborted();
        (samples[action] ??= []).push(elapsed);
        console.log(action, samples[action].length, elapsed);
      };
      try {
        if (journey === "published") await run(rtt, count, cleanup, record);
        else await run(await fixture(rtt, cleanup), record);
        slot.check();
        const p95: Record<string, number> = {};
        const limits: Record<string, number> = targets;
        for (const action of Object.keys(limits)) expect(samples[action]).toBeDefined();
        for (const [action, times] of Object.entries(samples)) {
          expect(times).toHaveLength(count);
          if (!smokeMode()) p95[action] = percentile(times, 0.95);
        }
        await writeProfileArtifact(`drive-${journey}-${rtt}`, {
          head,
          scale: smokeMode() ? "pilot" : "full",
          rtt,
          count,
          smoke: smokeMode(),
          samples,
          p95,
          targets,
          platform: process.platform,
          node: process.version,
          cpus: cpus().length,
          totalBytes: totalmem(),
        });
        for (const [action, limit] of Object.entries(limits)) {
          if (!smokeMode()) expect.soft(p95[action], action).toBeLessThan(limit);
        }
      } finally {
        try {
          for (const close of cleanup.reverse())
            await close().catch((error) => expect.soft(error).toBeUndefined());
        } finally {
          slot.release();
        }
      }
    });
  }
}
