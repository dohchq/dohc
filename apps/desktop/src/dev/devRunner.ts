import { randomBytes, randomUUID } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { diagnosticOf } from "@dohc/app-backend-runtime";
import { compileDatasetOperations } from "@dohc/app-backend-runtime/dataset-compiler";
import { JournalError } from "@dohc/app-backend-runtime/journal";
import type { StagedAppSummary } from "@dohc/cli/app-publication";
import { compileClosedApp } from "../workspaces/closedAppCompiler";
import { isInside } from "../security/pathContainment";
import { createLocalAppLaunchHost, type LocalAppLaunchSession } from "../workspaces/localAppLaunch";
import { createLocalDatasetHost } from "../workspaces/localDatasetHost";
import { createLocalStagedApps, DatasetSchemaChangedError } from "../workspaces/localStagedApps";
import { readLocalStateFrom } from "../workspaces/workspaceLocalState";
import { createDevSources, type DevSources } from "./devSources";

/** One operation to run after a build: `name`, or `alias.name` in an app with several Collections. */
export interface DevCall {
  name: string;
  input: unknown;
}
export type DevEvent =
  | { event: "ready"; url: string; operations: string[]; ms: number }
  | { event: "rebuilt"; ms: number; emptied?: true }
  | { event: "failed"; message: string; running: boolean }
  | { event: "call"; operation: string; ok: true; result: unknown }
  | { event: "call"; operation: string; ok: false; message: string }
  | { event: "refused"; operation: string; message: string }
  | { event: "crashed"; message: string }
  | { event: "warning"; message: string }
  | { event: "checked"; ok: boolean; operations: string[]; ms: number };

export interface DevAppOptions {
  /** The app's folder, inside `root`, with links resolved. */
  folder: string;
  root: string;
  calls: readonly DevCall[];
  allowNetwork: boolean;
  /** The installed package's runtime files. Without them, the repository's own. */
  runtime?: { child: string; persistentChild: string };
  report(event: DevEvent): void;
  signal: AbortSignal;
}

export const DEV_DEFAULT_PORT = 4400;
const SETTLE_MS = 60;
/** The port asked for belongs to another program, before the app ever ran. */
export class DevPortInUseError extends Error {}
const list = new Intl.ListFormat("en");
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
/** The page only hears that an operation failed. Its owner also hears what the code threw. */
const operationMessage = (error: unknown) => {
  const thrown = diagnosticOf(error);
  return thrown === undefined ? messageOf(error) : `${messageOf(error)} ${thrown}`;
};

// Each store is a folder this process just made, so nothing else opens it.
const stores = new Map<string, { localStateReady: true }>();
const openStores = {
  currentBinding: ({ rootPath }: { rootPath: string }) => stores.get(rootPath) ?? null,
  localStateOpenAt: async (rootPath: string) => {
    const open = stores.get(rootPath);
    return open ? { current: () => stores.get(rootPath) === open } : null;
  },
};

type DevStore = Awaited<ReturnType<typeof openStore>>;
/** A private, temporary home for the app's records. Closing it removes it. */
async function openStore(options: DevAppOptions, lifetime: AbortSignal) {
  const { report, runtime, allowNetwork } = options;
  const workspaceId = randomUUID();
  const workspaceRoot = await realpath(await mkdtemp(join(tmpdir(), "dohc-dev-")));
  const closing: (() => Promise<unknown>)[] = [
    () => rm(workspaceRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }),
  ];
  let closed: Promise<void> | undefined;
  const close = () =>
    (closed ??= (async () => {
      let failure: { error: unknown } | undefined;
      for (const step of closing.reverse())
        await step().catch((error: unknown) => {
          failure ??= { error };
        });
      if (failure) throw failure.error;
    })());
  try {
    await mkdir(join(workspaceRoot, ".dohc", "local"), { recursive: true, mode: 0o700 });
    stores.set(workspaceRoot, { localStateReady: true });
    closing.push(async () => stores.delete(workspaceRoot));
    readLocalStateFrom(openStores);
    const host = await createLocalDatasetHost({
      workspaceId,
      workspaceRoot,
      localPersonId: () => "dohc-dev",
      holder: { here: () => ({ installId: "dohc-dev", label: "dohc-dev" }), required: () => false },
      compile: (source, path, signal) => compileDatasetOperations(source, path, { signal }),
      ...(runtime && {
        runtime: { entryPath: runtime.child },
        persistentRuntime: { entryPath: runtime.persistentChild },
      }),
    });
    closing.push(() => host.close());
    const staged = createLocalStagedApps({
      workspaceId,
      workspaceRoot,
      assertCurrent() {},
      compile: compileClosedApp,
      preflightCreate: (input) => host.preflightCreate(input),
      async tryApprovedArtifacts(datasetId) {
        try {
          return host.approvedArtifacts(datasetId);
        } catch (error) {
          if (
            error instanceof JournalError &&
            error.message === "This Collection is not set up yet."
          )
            return null;
          throw error;
        }
      },
      prepareCreate: (input) => host.prepare(input),
      approveCreate: (input) => host.approve(input),
      discardCreate: (preparationId) => host.discard(preparationId),
      prepareMigrationCandidate: (input) => host.prepareMigrationCandidate(input),
      approveMigrationCandidate: (input) => host.approveMigrationCandidate(input),
      discardMigrationCandidate: (input) => host.discardMigrationCandidate(input),
      activateApp: (prepared, signal, agent) => host.apps.activate(prepared, signal, agent),
      withExclusiveDatasets: (datasetIds, signal, work) =>
        host.withExclusiveDatasets(datasetIds, signal, (exclusive) =>
          work({
            approveCreate: (input) => exclusive.approve(input),
            approveMigrationCandidate: (input) => exclusive.approveMigrationCandidate(input),
          }),
        ),
    });
    const launcher = await createLocalAppLaunchHost({
      lifetime,
      isolated: !allowNetwork,
      backend: {
        ...host.apps,
        // The page's own requests: a refusal the app may swallow still shows in the terminal.
        async request(publicationId, action, input, signal, activated, visitor) {
          try {
            return await host.apps.request(
              publicationId,
              action,
              input,
              signal,
              activated,
              visitor,
            );
          } catch (error) {
            if (!signal?.aborted)
              report({
                event: "refused",
                operation: String((input as { operation?: unknown } | null)?.operation ?? action),
                message: operationMessage(error),
              });
            throw error;
          }
        },
      },
    });
    closing.push(() => launcher.close());
    return { apps: host.apps, staged, launcher, close };
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}

interface DevBuild {
  publicationId: string;
  authorityRevision: number;
  sourceRevision: string;
  /** The Collections were as the last build left them. */
  unchanged: boolean;
  operations: Map<string, { operation: string; dataset?: string }>;
}

/** Why dohc-dev can't run this app at all, or what it runs without. */
function limits(summary: StagedAppSummary, allowNetwork: boolean) {
  const documents = summary.capabilities.some((capability) => capability.kind !== "dataset");
  if (documents)
    throw new Error(
      `${summary.appRoot} uses a Document Collection, which keeps its records in Markdown files. dohc-dev runs apps with Data Collections. Open this app in dohc.`,
    );
  const secret = summary.likelySecrets[0];
  if (secret && allowNetwork)
    throw new Error(
      `${secret.path} seems to contain a secret key (${secret.prefix}…), and --allow-network lets the app send it anywhere. Remove the key, or run without --allow-network.`,
    );
  const without = [
    ...(summary.external ? ["calls to outside services"] : []),
    ...(summary.workSummary ? ["the work summary"] : []),
    ...(summary.agent ? ["messages to your agent"] : []),
    ...(summary.signIn ? ["sign-in"] : []),
  ];
  return [
    ...summary.likelySecrets.map(
      ({ path, prefix }) =>
        `${path} seems to contain a secret key (${prefix}…). Anyone who can open the app can read it.`,
    ),
    ...(without.length
      ? [`dohc-dev runs this app without ${list.format(without)}. Open it in dohc to try those.`]
      : []),
  ];
}

function createDevApp(options: DevAppOptions) {
  const { report, signal, allowNetwork } = options;
  const appRoot = relative(options.root, options.folder).replaceAll("\\", "/");
  const warned = new Set<string>();

  async function build(store: DevStore, sources: DevSources): Promise<DevBuild> {
    const summary = await store.staged.stage({
      appRoot,
      deferredWrites: [],
      adapter: sources.adapter,
      signal,
    });
    for (const message of limits(summary, allowNetwork)) {
      if (warned.has(message)) continue;
      warned.add(message);
      report({ event: "warning", message });
    }
    const { publicationId, authorityRevision } = await store.staged.approve({
      stageId: summary.stageId,
      reviewDigest: summary.reviewDigest,
      signal,
      // Whoever runs dohc-dev runs their own code on an empty store. It holds no work summary to protect.
      fromWindow: true,
    });
    const operations: DevBuild["operations"] = new Map();
    for (const capability of summary.capabilities) {
      if (capability.kind !== "dataset") continue;
      const dataset = capability.alias;
      for (const { name } of capability.operations)
        operations.set(dataset === undefined ? name : `${dataset}.${name}`, {
          operation: name,
          ...(dataset === undefined ? {} : { dataset }),
        });
    }
    return {
      publicationId,
      authorityRevision,
      sourceRevision: summary.sourceRevision,
      unchanged: summary.collections.every((collection) => collection.action === "unchanged"),
      operations,
    };
  }

  async function runCalls(store: DevStore, app: DevBuild): Promise<boolean> {
    let ok = true;
    for (const { name, input } of options.calls) {
      const target = app.operations.get(name);
      try {
        if (!target)
          throw new Error(
            `This app has no operation "${name}". Its operations: ${[...app.operations.keys()].join(", ") || "none"}.`,
          );
        const { result } = (await store.apps.request(
          app.publicationId,
          "invoke",
          {
            authorityRevision: app.authorityRevision,
            ...target,
            idempotencyKey: randomUUID(),
            input,
          },
          signal,
        )) as { result: unknown };
        report({ event: "call", operation: name, ok: true, result });
      } catch (error) {
        signal.throwIfAborted();
        ok = false;
        report({ event: "call", operation: name, ok: false, message: operationMessage(error) });
      }
    }
    return ok;
  }

  return {
    openStore: () => openStore(options, signal),
    sources: () => createDevSources({ root: options.root, appRoot }),
    build,
    runCalls,
  };
}

const secret = () => randomBytes(32).toString("base64url");

/** Builds the app once, loads its page over HTTP, and runs the calls. Whether all of it worked. */
export async function checkApp(options: DevAppOptions): Promise<boolean> {
  const { report, signal } = options;
  const started = performance.now();
  const app = createDevApp(options);
  const store = await app.openStore();
  let ok = false,
    operations: string[] = [];
  try {
    const built = await app.build(store, app.sources());
    operations = [...built.operations.keys()];
    const session = await store.launcher.launchSession(built.publicationId, signal, {
      dev: { port: 0, secret: secret(), onCrash() {} },
    });
    const { origin, hash } = new URL(session.url);
    const page = await fetch(`${origin}/bootstrap`, { signal });
    const document = await fetch(`${origin}/resume`, {
      method: "POST",
      headers: { origin, "x-dohc-app-proof": hash.slice(1) },
      signal,
    });
    if (!page.ok || !document.ok || !((await document.json()) as { html?: string }).html)
      throw new Error(
        `The app built, but its page did not load (${page.status}, ${document.status}).`,
      );
    ok = await app.runCalls(store, built);
  } catch (error) {
    signal.throwIfAborted();
    report({ event: "failed", message: messageOf(error), running: false });
  } finally {
    await store.close();
  }
  report({ event: "checked", ok, operations, ms: Math.round(performance.now() - started) });
  return ok;
}

/** Runs the app at one link and rebuilds it on every save, until `signal` aborts. */
export async function watchApp(options: DevAppOptions & { port?: number }): Promise<void> {
  const { report, signal } = options;
  const app = createDevApp(options);
  const link = { port: options.port ?? DEV_DEFAULT_PORT, secret: secret() };
  let store: DevStore | undefined,
    session: LocalAppLaunchSession | undefined,
    last: DevBuild | undefined,
    failed = false;

  async function open(on: DevStore, built: DevBuild) {
    await session?.stop();
    const launch = (port: number) =>
      on.launcher.launchSession(built.publicationId, signal, {
        dev: {
          port,
          secret: link.secret,
          onCrash: (message) => report({ event: "crashed", message }),
        },
      });
    session = await launch(link.port).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EADDRINUSE" && error.code !== "EACCES") throw error;
      if (last || options.port !== undefined)
        throw new DevPortInUseError(
          `Port ${link.port} is in use. Stop what uses it, or choose another with --port.`,
          { cause: error },
        );
      return launch(0);
    });
    link.port = Number(new URL(session.url).port);
  }

  async function build(sources: DevSources) {
    const started = performance.now();
    store ??= await app.openStore();
    let on = store,
      built: DevBuild;
    try {
      built = await app.build(on, sources);
    } catch (error) {
      if (!(error instanceof DatasetSchemaChangedError)) throw error;
      // New tables start empty: the old records have nowhere to go without a migration.
      on = await app.openStore();
      try {
        built = await app.build(on, sources);
      } catch (error) {
        await on.close();
        throw error;
      }
    }
    const emptied = on !== store;
    if (
      last &&
      !emptied &&
      !failed &&
      built.unchanged &&
      built.sourceRevision === last.sourceRevision &&
      session?.isAlive()
    )
      return;
    if (!last || emptied) await app.runCalls(on, built);
    const old = store;
    store = on;
    await open(on, built);
    const first = !last;
    last = built;
    failed = false;
    const ms = Math.round(performance.now() - started);
    if (first)
      report({ event: "ready", url: session!.url, operations: [...built.operations.keys()], ms });
    else report({ event: "rebuilt", ms, ...(emptied ? { emptied } : {}) });
    if (emptied) await old.close();
  }

  const watchers = new Map<string, FSWatcher>();
  let wake = Promise.withResolvers<void>();
  const woken = () => wake.resolve();
  signal.addEventListener("abort", woken, { once: true });
  function watchFolders(folders: readonly string[]) {
    for (const [folder, watcher] of watchers) {
      if (folders.includes(folder)) continue;
      watcher.close();
      watchers.delete(folder);
    }
    for (const folder of folders) {
      if (watchers.has(folder)) continue;
      try {
        const watcher = watch(folder, woken);
        // A folder that went away. The one above it reports that, and the next look drops this one.
        watcher.on("error", () => {
          watcher.close();
          watchers.delete(folder);
          woken();
        });
        watchers.set(folder, watcher);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw new Error(
          `dohc-dev can't watch ${folder} for changes: ${messageOf(error)}. Start it again.`,
          { cause: error },
        );
      }
    }
  }

  try {
    let sources: DevSources | undefined;
    while (!signal.aborted) {
      wake = Promise.withResolvers<void>();
      try {
        if (!sources || (await sources.changed())) {
          sources = app.sources();
          try {
            await build(sources);
          } catch (error) {
            signal.throwIfAborted();
            // A save landed during the build. What it says now decides.
            if (await sources.changed()) continue;
            throw error;
          } finally {
            if (!signal.aborted) watchFolders(await sources.folders());
          }
          // A save between the build's reads and the first look at its folders woke nobody.
          if (await sources.changed()) continue;
        } else watchFolders(await sources.folders());
      } catch (error) {
        if (signal.aborted) break;
        if (error instanceof DevPortInUseError && !last) throw error;
        failed = true;
        report({ event: "failed", message: messageOf(error), running: !!session?.isAlive() });
      }
      if (signal.aborted) break;
      await wake.promise;
      // An editor writes a file in steps. Waiting for the last one saves a build of half a file.
      await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
    }
  } finally {
    signal.removeEventListener("abort", woken);
    for (const watcher of watchers.values()) watcher.close();
    await session?.stop();
    await store?.close();
  }
}

/** The app's folder and the folder its paths start at: the one above it, unless `root` names another. */
export async function devFolders(folder: string, root?: string) {
  const app = await realpath(folder);
  const from = root === undefined ? dirname(app) : await realpath(root);
  if (app === from || !isInside(from, app))
    throw new Error(
      app === from
        ? `The app folder must be a folder inside ${from}, not ${from} itself.`
        : `${app} is not inside ${from}. Choose a --root that holds the app folder.`,
    );
  return { folder: app, root: from };
}
