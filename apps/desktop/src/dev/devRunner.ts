import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { watch, type FSWatcher } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { diagnosticOf } from "@dohc/app-backend-runtime";
import { compileDatasetOperations } from "@dohc/app-backend-runtime/dataset-compiler";
import { JournalError } from "@dohc/app-backend-runtime/journal";
import type { StagedAppSummary } from "@dohc/cli/app-publication";
import type { JsonValue } from "@dohc/app-backend-runtime";
import { needsPerson } from "../workspaces/actionApprovals";
import { compileClosedApp } from "../workspaces/closedAppCompiler";
import { createLocalAppLaunchHost, type LocalAppLaunchSession } from "../workspaces/localAppLaunch";
import {
  createLocalDatasetHost,
  type LocalDatasetInvocation,
} from "../workspaces/localDatasetHost";
import { createLocalStagedApps, DatasetSchemaChangedError } from "../workspaces/localStagedApps";
import { copiedRecords } from "../workspaces/privateCopyRecords";
import { readLocalStateFrom } from "../workspaces/workspaceLocalState";
import { createDevSources, type DevSources } from "./devSources";
import type { AppCollection } from "./operationTypes";

/** One operation to run after a build: `name`, or `alias.name` in an app with several Collections. */
export interface DevCall {
  name: string;
  input: JsonValue;
}
/** A Collection that started with the records a private copy holds, and when dohc took them. */
export interface DevRecords {
  collection: string;
  savedAtMs: number;
}
interface DevCompanion {
  appRoot: string;
  operations: string[];
}
export type DevEvent =
  /** `--new` wrote the app into this folder. */
  | { event: "created"; folder: string }
  | {
      event: "ready";
      url: string;
      operations: string[];
      records: DevRecords[];
      ms: number;
      appRoot?: string;
      companion?: DevCompanion & { url: string };
    }
  /** `restarted` when the tables or a migration changed, so the Collections started over. */
  | { event: "rebuilt"; ms: number; restarted?: { records: DevRecords[] } }
  /** A save that changed nothing the app is built from. */
  | { event: "unchanged" }
  | { event: "failed"; message: string; running: boolean }
  | { event: "call"; operation: string; ok: true; result: unknown }
  | { event: "call"; operation: string; ok: false; message: string }
  | { event: "refused"; operation: string; message: string; appRoot?: string }
  | { event: "crashed"; message: string; appRoot?: string }
  | { event: "warning"; message: string }
  | {
      event: "checked";
      ok: boolean;
      operations: string[];
      records: DevRecords[];
      ms: number;
      companion?: DevCompanion;
    };

export interface DevAppOptions {
  /** The app's folder, inside `root`, with links resolved. */
  folder: string;
  root: string;
  /** The workspace around the app, which holds a private copy's records. */
  workspace: string | null;
  calls: readonly DevCall[];
  allowNetwork: boolean;
  /** Start every Collection empty, also where a private copy holds records for it. */
  empty: boolean;
  /** The SQL file for each Collection whose tables changed, as staging an app in dohc takes them. */
  migrations: Readonly<Record<string, string>>;
  /** The installed package's runtime files. Without them, the repository's own. */
  runtime?: { child: string; persistentChild: string };
  /** Hears the app's Collections after each build that works, for the app's editor. */
  built?(folder: string, collections: readonly AppCollection[]): Promise<void>;
  report(event: DevEvent): void;
  signal: AbortSignal;
}

export const DEV_DEFAULT_PORT = 4400;
const SETTLE_MS = 60;
/** Saving a file doesn't fix this, so waiting for a save is no use. */
class DevStoppedError extends Error {}
const list = new Intl.ListFormat("en");
const messageOf = (error: unknown) => {
  if (error instanceof DatasetSchemaChangedError)
    return `The tables of "${error.collection}" changed, and this private copy holds records for them. Write the SQL that changes the old tables into the new ones in a file, and add --migration ${error.datasetPath}=<file.sql>. Or add --empty to start without records.`;
  return error instanceof Error ? error.message : String(error);
};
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

const STORE = /^dohc-dev-(\d+)-[A-Za-z0-9]{6}$/u;
const running = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};
/** Removes the stores of runs that were killed before they could. They can hold a private copy's records. */
export async function removeLeftStores(): Promise<void> {
  for (const name of await readdir(tmpdir()).catch(() => [])) {
    const pid = STORE.exec(name)?.[1];
    if (pid === undefined || running(Number(pid))) continue;
    const path = join(tmpdir(), name);
    const stats = await lstat(join(path, ".dohc", "local")).catch(() => null);
    // In a temp folder that people share, only this person's own.
    if (stats?.isDirectory() && stats.uid === (process.getuid?.() ?? stats.uid))
      await rm(path, { recursive: true, force: true }).catch(() => undefined);
  }
}

type DevStore = Awaited<ReturnType<typeof openStore>>;
/** A private, temporary home for the app's records. Closing it removes it, or says what is left. */
async function openStore(options: DevAppOptions, lifetime: AbortSignal) {
  const { report, runtime, allowNetwork } = options;
  const workspaceId = randomUUID();
  const workspaceRoot = await realpath(await mkdtemp(join(tmpdir(), `dohc-dev-${process.pid}-`)));
  const records: DevRecords[] = [];
  // Only paired runs have two possible sources for a page event.
  const pairedRoots = new Map<string, string>();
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
      if (failure)
        report({
          event: "warning",
          message: `Could not clean up ${workspaceRoot}: ${messageOf(failure.error)}`,
        });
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
      async tryApprovedArtifacts(datasetId, abort) {
        try {
          return host.approvedArtifacts(datasetId);
        } catch (error) {
          if (
            error instanceof JournalError &&
            error.message === "This Collection is not set up yet."
          ) {
            const copied =
              options.empty || !options.workspace
                ? null
                : await copiedRecords(options.workspace, datasetId);
            if (!copied) return null;
            const collection = copied.start.revision.definition.name;
            if (allowNetwork)
              throw new DevStoppedError(
                `This private copy holds the records of "${collection}", and --allow-network lets the page send them anywhere. Add --empty to run without them, or leave out --allow-network.`,
              );
            await host.startWithRecords({ ...copied.start, signal: abort });
            records.push({ collection, savedAtMs: copied.savedAtMs });
            return host.approvedArtifacts(datasetId);
          }
          throw error;
        }
      },
      prepareCreate: (input) => host.prepare(input),
      discardCreate: (preparationId) => host.discard(preparationId),
      prepareMigrationCandidate: (input) => host.prepareMigrationCandidate(input),
      approveMigrationCandidate: (input) => host.approveMigrationCandidate(input),
      discardMigrationCandidate: (input) => host.discardMigrationCandidate(input),
      // The store is this run's own. A private copy's records in it are a copy too, and the app can't send them anywhere.
      admitApp: async () => ({ agent: null, window: true }),
      activateApp: (prepared, signal, agent) => host.apps.activate(prepared, signal, agent),
      withExclusiveDatasets: host.withExclusiveDatasets,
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
                appRoot: pairedRoots.get(publicationId),
                operation: String((input as { operation?: unknown } | null)?.operation ?? action),
                message: operationMessage(error),
              });
            throw error;
          }
        },
      },
    });
    closing.push(() => launcher.close());
    return {
      apps: host.apps,
      invoke: host.invoke,
      approvedArtifacts: host.approvedArtifacts,
      staged,
      launcher,
      pairedRoots,
      records,
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

interface DevBuild {
  publicationId: string;
  authorityRevision: number;
  sourceRevision: string;
  collections: StagedAppSummary["collections"];
  /** The Collections were as the last build left them. */
  unchanged: boolean;
  operations: Map<
    string,
    {
      asApp: { operation: string; dataset?: string };
      asOwner: Pick<
        LocalDatasetInvocation,
        "datasetId" | "revision" | "revisionSha256" | "operationId"
      >;
    }
  >;
}

/** Why dohc-dev can't run this app at all, or what it runs without. */
function limits(summary: StagedAppSummary, allowNetwork: boolean) {
  const documents = summary.capabilities.some((capability) => capability.kind !== "dataset");
  if (documents)
    throw new Error(
      `${summary.appRoot} uses a Document Collection, which keeps its records in Markdown files. dohc-dev runs apps with Data Collections. Open this app in dohc.`,
    );
  if (summary.external)
    throw new Error(
      `${summary.appRoot} calls outside services, which dohc-dev can't do. Open this app in dohc.`,
    );
  const secret = summary.likelySecrets[0];
  if (secret && allowNetwork)
    throw new Error(
      `${secret.path} seems to contain a secret key (${secret.prefix}…), and --allow-network lets the app send it anywhere. Remove the key, or run without --allow-network.`,
    );
  const without = [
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

function createDevApp(options: DevAppOptions, folder = options.folder) {
  const { report, signal, allowNetwork } = options;
  const appRoot = relative(options.root, folder).replaceAll("\\", "/");
  const warned = new Set<string>();

  async function build(
    store: DevStore,
    sources: DevSources,
    migrations: Record<string, string>,
    alongside?: DevBuild,
  ): Promise<DevBuild> {
    const summary = await store.staged
      .stage({
        appRoot,
        migrations,
        deferredWrites: [],
        adapter: sources.adapter,
        signal,
      })
      .catch((error: unknown) => {
        if (!alongside || !(error instanceof DatasetSchemaChangedError)) throw error;
        if (alongside.collections.some((c) => c.datasetPath === error.datasetPath))
          throw new Error(
            `Both apps must use the same files and revision of "${error.collection}".`,
            { cause: error },
          );
        throw new Error(
          `The tables of "${error.collection}" changed. Run ${appRoot} first with --migration ${error.datasetPath}=<file.sql>, or use --empty to start without records.`,
          { cause: error },
        );
      });
    // Files read on both sides of a save fit no version of the app.
    if (await sources.stale())
      throw new Error("A file changed while dohc-dev was reading the app. Run it again.");
    for (const message of limits(summary, allowNetwork)) {
      if (warned.has(message)) continue;
      warned.add(message);
      report({ event: "warning", message });
    }
    if (alongside) {
      // The second approval must never replace the first app's Collection rules.
      let shared = false;
      for (const next of summary.collections) {
        const first = alongside.collections.find((item) => item.datasetId === next.datasetId);
        if (!first) continue;
        if (
          next.datasetPath !== first.datasetPath ||
          next.targetRevisionSha256 !== first.targetRevisionSha256
        )
          throw new Error(`Both apps must use the same files and revision of "${first.name}".`);
        shared = true;
      }
      if (!shared) throw new Error("--with needs two apps that use a common Data Collection.");
    }
    const { publicationId, authorityRevision } = await store.staged.approve({
      stageId: summary.stageId,
      reviewDigest: summary.reviewDigest,
      signal,
      // Whoever runs dohc-dev runs their own code on a store of its own. It holds no work summary to protect.
      fromWindow: true,
    });
    const collections = summary.capabilities.filter((capability) => capability.kind === "dataset");
    await options.built?.(
      folder,
      collections.map((capability) => {
        const { revision, ...rules } = store.approvedArtifacts(capability.datasetId);
        return { capability, definition: revision.definition, ...rules };
      }),
    );
    const operations: DevBuild["operations"] = new Map();
    for (const capability of collections) {
      const { alias: dataset, datasetId, revision, revisionSha256 } = capability;
      for (const { name, operationId } of capability.operations)
        operations.set(dataset === undefined ? name : `${dataset}.${name}`, {
          asApp: { operation: name, ...(dataset === undefined ? {} : { dataset }) },
          asOwner: { datasetId, revision, revisionSha256, operationId },
        });
    }
    return {
      publicationId,
      authorityRevision,
      collections: summary.collections,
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
        const call = { idempotencyKey: randomUUID(), input };
        const { authorityRevision } = app;
        const { result } = (await store.apps
          .request(
            app.publicationId,
            "invoke",
            { authorityRevision, ...target.asApp, ...call },
            signal,
          )
          .catch((error: unknown) => {
            const { datasetId, operationId } = target.asOwner;
            const { definition } = store.approvedArtifacts(datasetId).revision;
            const action = definition.operations.find((op) => op.operationId === operationId);
            if (!needsPerson(error) || !action?.needsApproval) throw error;
            // Whoever passed --call is the person who would say yes in dohc's window.
            return store.invoke({ ...target.asOwner, ...call, approved: true, signal });
          })) as { result: unknown };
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
    appRoot,
    openStore: () => openStore(options, signal),
    sources: () => createDevSources({ root: options.root, appRoot }),
    build,
    runCalls,
  };
}

const secret = () => randomBytes(32).toString("base64url");

function launch(
  options: DevAppOptions & { port?: number },
  store: DevStore,
  built: DevBuild,
  link: { port: number; secret: string },
  rebuilding = false,
) {
  const appRoot = store.pairedRoots.get(built.publicationId);
  const open = (port: number) =>
    store.launcher.launchSession(built.publicationId, options.signal, {
      dev: {
        port,
        secret: link.secret,
        fixedBuild: appRoot !== undefined,
        onCrash: (message) => options.report({ event: "crashed", message, appRoot }),
      },
    });
  return open(link.port).catch((error: NodeJS.ErrnoException) => {
    if (link.port === 0 || (error.code !== "EADDRINUSE" && error.code !== "EACCES")) throw error;
    if (!rebuilding && options.port === undefined) return open(0);
    throw new (rebuilding ? Error : DevStoppedError)(
      `Port ${link.port} is in use. Stop what uses it, or choose another with --port.`,
      { cause: error },
    );
  });
}

async function checkPage(url: string, signal: AbortSignal) {
  const { origin, hash } = new URL(url);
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
}

/** Check one or both pages, or keep a pair together until stopped. A restart replaces both. */
export async function runFixedBuild(
  options: DevAppOptions & { check: boolean; companion?: string; port?: number },
): Promise<boolean> {
  const { report, signal, check } = options;
  const started = performance.now();
  const app = createDevApp(options);
  const store = await app.openStore();
  let ok = false,
    operations: string[] = [],
    companion: DevCompanion | undefined;
  try {
    const sources = app.sources();
    const built = await app.build(store, sources, { ...options.migrations });
    operations = [...built.operations.keys()];
    let second: DevBuild | undefined;
    if (options.companion) {
      const other = createDevApp(options, options.companion);
      // Stage in order. Shared records (and any migration) are already in the store.
      second = await other.build(store, other.sources(), {}, built);
      if (await sources.stale()) throw new Error("The first app changed. Run both apps again.");
      companion = { appRoot: other.appRoot, operations: [...second.operations.keys()] };
      store.pairedRoots.set(built.publicationId, app.appRoot);
      store.pairedRoots.set(second.publicationId, other.appRoot);
    }
    const first = await launch(options, store, built, {
      port: check ? 0 : (options.port ?? DEV_DEFAULT_PORT),
      secret: secret(),
    });
    const other = second && (await launch(options, store, second, { port: 0, secret: secret() }));
    if (check) {
      await checkPage(first.url, signal);
      if (other) await checkPage(other.url, signal);
    }
    ok = await app.runCalls(store, built);
    if (!check && companion && other) {
      signal.throwIfAborted();
      report({
        event: "ready",
        appRoot: app.appRoot,
        url: first.url,
        operations,
        records: store.records,
        companion: { ...companion, url: other.url },
        ms: Math.round(performance.now() - started),
      });
      const ended = AbortSignal.any([signal, first.ended, other.ended]);
      if (!ended.aborted) await once(ended, "abort");
      await Promise.all([first.stop(), other.stop()]);
      if (!signal.aborted) throw new Error("One app closed. Run both apps again.");
      return true;
    }
  } catch (error) {
    signal.throwIfAborted();
    ok = false;
    report({ event: "failed", message: messageOf(error), running: false });
  } finally {
    await store.close();
  }
  const ms = Math.round(performance.now() - started);
  if (check) report({ event: "checked", ok, operations, records: store.records, ms, companion });
  return ok;
}

/** Runs the app at one link and rebuilds it on every save, until `signal` aborts. */
export async function watchApp(options: DevAppOptions & { port?: number }): Promise<void> {
  const { report, signal } = options;
  const app = createDevApp(options);
  const link = { port: options.port ?? DEV_DEFAULT_PORT, secret: secret() };
  let store: DevStore | undefined,
    // The migrations the store's records went through.
    migrated: string | undefined,
    session: LocalAppLaunchSession | undefined,
    last: DevBuild | undefined,
    failed = false;

  async function open(on: DevStore, built: DevBuild) {
    await session?.stop();
    session = await launch(options, on, built, link, !!last);
    link.port = Number(new URL(session.url).port);
  }

  async function build(sources: DevSources) {
    const started = performance.now(),
      before = store,
      migrations = await sources.digest(Object.values(options.migrations));
    const fresh = async () => {
      on = await app.openStore();
      return app.build(on, sources, { ...options.migrations });
    };
    let on = before;
    try {
      // The last build's store already went through its migrations.
      const built =
        on && migrations === migrated
          ? await app.build(on, sources, {}).catch((error: unknown) => {
              // Records from before the change don't fit new tables. The Collections start over.
              if (error instanceof DatasetSchemaChangedError) return fresh();
              throw error;
            })
          : await fresh();
      const current = on!;
      const restarted = before !== undefined && current !== before;
      if (
        !restarted &&
        !failed &&
        built.unchanged &&
        built.sourceRevision === last?.sourceRevision &&
        session?.isAlive()
      )
        return report({ event: "unchanged" });
      if (!last || restarted) await app.runCalls(current, built);
      await open(current, built);
      const ms = Math.round(performance.now() - started),
        { records } = current;
      if (last) report({ event: "rebuilt", ms, ...(restarted && { restarted: { records } }) });
      else {
        const operations = [...built.operations.keys()];
        report({ event: "ready", url: session!.url, operations, records, ms });
      }
      store = current;
      migrated = migrations;
      last = built;
      failed = false;
    } finally {
      // The store this build replaced, or the one it opened and never got to use.
      for (const unused of new Set([before, on])) if (unused !== store) await unused?.close();
    }
  }

  const watchers = new Map<string, { watcher: FSWatcher; identity: string }>();
  let wake = Promise.withResolvers<void>();
  const woken = () => wake.resolve();
  signal.addEventListener("abort", woken, { once: true });
  function unwatch(folder: string) {
    watchers.get(folder)?.watcher.close();
    watchers.delete(folder);
  }
  async function watchFolders(folders: readonly string[]) {
    for (const folder of watchers.keys()) if (!folders.includes(folder)) unwatch(folder);
    for (const folder of folders) {
      const stats = await lstat(folder, { bigint: true }).catch(() => null);
      // On Linux a watcher stays with the folder it opened, also after another takes its name and its inode.
      const identity = stats?.isDirectory() ? `${stats.ino}:${stats.birthtimeNs}` : undefined;
      if (watchers.get(folder)?.identity !== identity) unwatch(folder);
      if (identity === undefined || watchers.has(folder)) continue;
      try {
        const watcher = watch(folder, woken);
        // A folder that went away. The one above it reports that, and the next look drops this one.
        watcher.on("error", () => {
          if (watchers.get(folder)?.watcher === watcher) unwatch(folder);
          woken();
        });
        watchers.set(folder, { watcher, identity });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw new DevStoppedError(
          `dohc-dev can't watch ${folder} for changes: ${messageOf(error)}`,
          { cause: error },
        );
      }
    }
    if (!watchers.size)
      throw new DevStoppedError(`${options.root} is gone, so there is nothing left to watch.`);
  }

  try {
    let sources: DevSources | undefined;
    while (!signal.aborted) {
      wake = Promise.withResolvers<void>();
      let failure: { error: unknown } | undefined;
      if (!sources || (await sources.changed())) {
        sources = app.sources();
        await build(sources).catch((error: unknown) => {
          failure = { error };
        });
      }
      if (signal.aborted) break;
      if (failure?.error instanceof DevStoppedError) throw failure.error;
      await watchFolders(await sources.folders());
      // A save the watchers were too late for. What the files say now decides, also about a failure.
      if (!(await sources.changed())) {
        if (failure) {
          failed = true;
          const message = messageOf(failure.error);
          report({ event: "failed", message, running: !!session?.isAlive() });
        }
        await wake.promise;
      }
      // An editor writes a file in steps. Waiting for the last one saves a build of half a file.
      await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
    }
  } finally {
    signal.removeEventListener("abort", woken);
    for (const { watcher } of watchers.values()) watcher.close();
    await session?.stop();
    await store?.close();
  }
}
