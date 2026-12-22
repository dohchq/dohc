import { createHash } from "node:crypto";
import { posix } from "node:path";
import {
  codeFilesOf,
  collectionAutomationId,
  stepsInOrder,
} from "@dohc/automation-executor/automation-plan";
import { parseDatasetDefinition } from "@dohc/security-contract/dataset";
import { parseAutomationsFile } from "@dohc/workspace-contracts/automations";
import {
  LINKS_CONNECTIONS_MAX_BYTES,
  SHARE_OMITTED_CONNECTIONS,
  type LinksConnectionEdge,
  type LinksConnectionNode,
  type LinksConnectionsResult,
} from "@dohc/workspace-contracts/links";
import { cutText } from "@dohc/workspace-contracts/names";
import { isSharedWithMePath } from "@dohc/workspace-core";
import type { VersionedLiveAdapter } from "@dohc/workspace-engine-client";
import { isDatasetDescriptor } from "./datasetAddress";
import { parseAppPublicationDeclaration } from "./ownerAppPublication";
import type { CollectionReadSource } from "./receivedShareCollections";
import type { RegistryEntry } from "./registryStore";
import { shareViewIsPresent } from "./shareViewMarker";

type Adapter = Pick<
  VersionedLiveAdapter,
  | "getActiveVersion"
  | "listTextFileMetadata"
  | "readTextFile"
  | "listCollections"
  | "getCollection"
  | "queryCollectionRecords"
>;
type Workspace = Pick<RegistryEntry, "workspaceId" | "shareView" | "shareMounts">;
export type GraphApp = {
  root: string;
  title: string;
  entryPath: string | null;
  sourceFiles: string[];
};
export type GraphApproval = { appRoot: string; targets: string[]; manifestSha256: string | null };
export type GraphGroup = { id: string; kind: string; name: string; slug: string };

export const CONNECTION_LIMITS = { collections: 200, datasets: 100, apps: 100, records: 200 };
const STRUCTURAL = new Set([
  "collection.yaml",
  "automations.yaml",
  "dataset.json",
  "app.publish.json",
  "dohc.json",
  "package.json",
]);
const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const join = (folder: string, name: string) => (folder === "." ? name : `${folder}/${name}`);
const edgeKey = (edge: LinksConnectionEdge) =>
  JSON.stringify([edge.source, edge.target, edge.kind, edge.approval]);

async function eachLimited<T, R>(items: readonly T[], work: (item: T) => Promise<R>) {
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await work(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(8, items.length) }, worker));
  return results;
}

export function fitConnections(result: LinksConnectionsResult): LinksConnectionsResult {
  const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value)) + 1;
  let budget =
    LINKS_CONNECTIONS_MAX_BYTES -
    size({ ...result, nodes: [], edges: [], records: [], complete: false });
  let complete = result.complete;
  const fits = (item: unknown) => {
    const cost = size(item);
    if (cost > budget) {
      complete = false;
      return false;
    }
    budget -= cost;
    return true;
  };
  const nodes = result.nodes.filter(fits);
  const ids = new Set(nodes.map((node) => node.id));
  const edges = result.edges.filter(
    (edge) =>
      ids.has(edge.source) &&
      (ids.has(edge.target) || edge.kind === "automation-runs-file") &&
      fits(edge),
  );
  const records = result.records
    .filter((entry) => ids.has(entry.collection) && fits({ ...entry, paths: [] }))
    .map((entry) => ({ ...entry, paths: entry.paths.filter(fits) }));
  return { ...result, nodes, edges, records, complete };
}

async function collectionGraph(adapter: Adapter, selected: (path: string) => boolean) {
  let complete = true;
  let failed = false;
  const missing = () => {
    failed = true;
    complete = false;
    return null;
  };
  const listed = (await adapter.listCollections()).collections
    .filter((entry) => !isSharedWithMePath(entry.path) && selected(`${entry.path}/collection.yaml`))
    .sort((a, b) => byText(a.path, b.path));
  if (listed.length > CONNECTION_LIMITS.collections) complete = false;
  const collections = listed.slice(0, CONNECTION_LIMITS.collections);
  const ids = new Set(collections.map((entry) => `collection:${entry.path}`));
  const details = await eachLimited(collections, async (summary) => {
    const [collection, query] = await Promise.all([
      adapter.getCollection({ collectionPath: summary.path }).catch(missing),
      adapter
        .queryCollectionRecords({ collectionPath: summary.path, limit: CONNECTION_LIMITS.records })
        .catch(missing),
    ]);
    return { summary, collection, query };
  });
  const nodes: LinksConnectionNode[] = [];
  const edges = new Map<string, LinksConnectionEdge>();
  const records: LinksConnectionsResult["records"] = [];
  for (const { summary, collection, query } of details) {
    const id = `collection:${summary.path}`;
    const paths = (query?.records ?? [])
      .map((record) => record.path)
      .filter(selected)
      .sort(byText);
    nodes.push({
      id,
      kind: "document-collection",
      path: summary.path,
      title: collection?.schema.name || posix.basename(summary.path),
      recordCount: selected(summary.path) ? (collection?.recordCount ?? 0) : paths.length,
    });
    if (query?.nextCursor && selected(query.nextCursor.recordPath)) complete = false;
    if (paths.length) records.push({ collection: id, paths });
    for (const field of collection?.schema.fields ?? []) {
      if (field.type !== "relation") continue;
      const relation: LinksConnectionEdge = {
        source: id,
        target: `collection:${field.collection}`,
        kind: "relation",
      };
      if (relation.target !== id && ids.has(relation.target))
        edges.set(edgeKey(relation), relation);
    }
  }
  return { collections, nodes, edges: [...edges.values()], records, complete, failed };
}

const finished = (result: Omit<LinksConnectionsResult, "scope">): LinksConnectionsResult =>
  fitConnections({
    scope: "workspace",
    ...result,
    nodes: result.nodes
      .map((node) => ({ ...node, title: cutText(node.title, 200) }))
      .sort((a, b) => byText(a.id, b.id)),
    edges: result.edges.sort((a, b) => byText(edgeKey(a), edgeKey(b))),
    records: result.records.sort((a, b) => byText(a.collection, b.collection)),
  });

export function createWorkspaceGraphConnections<W extends Workspace>(deps: {
  withAdapter<T>(
    workspace: W | CollectionReadSource["workspace"],
    run: (adapter: Adapter) => Promise<T>,
  ): Promise<T | null>;
  receivedCollections(workspace: W): CollectionReadSource | null;
  apps(workspace: W): Promise<GraphApp[]>;
  approvals(workspace: W): Promise<GraphApproval[]>;
  groups(workspace: W): Promise<GraphGroup[]>;
}) {
  const cache = new Map<string, { key: string; value: LinksConnectionsResult }>();

  async function read(workspace: W, adapter: Adapter): Promise<LinksConnectionsResult> {
    const { workspaceId } = workspace;
    const versionId = (await adapter.getActiveVersion({ workspaceId }))?.id ?? "main";
    const files = await adapter.listTextFileMetadata({ workspaceId, versionId });
    const [approvals, groups] = await Promise.all([
      deps.approvals(workspace),
      deps.groups(workspace),
    ]);
    const mountsCovered = !workspace.shareMounts?.length;
    const signature = createHash("sha256").update(
      JSON.stringify([versionId, approvals, groups, mountsCovered]),
    );
    const collectionFolders = new Set(
      files
        .filter((file) => posix.basename(file.path) === "collection.yaml")
        .map((file) => posix.dirname(file.path)),
    );
    for (const file of files)
      signature.update(
        STRUCTURAL.has(posix.basename(file.path)) || collectionFolders.has(posix.dirname(file.path))
          ? `${file.path}\0${file.sha256}\n`
          : `${file.path}\n`,
      );
    const key = signature.digest("hex");
    const cached = cache.get(workspaceId);
    if (cached?.key === key) return cached.value;

    const shas = new Map(files.map((file) => [file.path, file.sha256]));
    const nodes = new Map<string, LinksConnectionNode>();
    const edges = new Map<string, LinksConnectionEdge>();
    const records: LinksConnectionsResult["records"] = [];
    let complete = true;
    const capped = <T>(items: T[], limit: number) => {
      if (items.length > limit) complete = false;
      return items.slice(0, limit);
    };
    const edge = (value: LinksConnectionEdge) => {
      if (value.source !== value.target) edges.set(edgeKey(value), value);
    };
    const readText = async (path: string) => {
      if (!shas.has(path)) return null;
      const file = await adapter.readTextFile({
        workspaceId,
        versionId,
        path,
        maxBytes: 256 * 1024,
      });
      return file && "text" in file && typeof file.text === "string" ? file.text : null;
    };
    const graph = await collectionGraph(adapter, () => true);
    if (!graph.complete) complete = false;
    for (const node of graph.nodes) nodes.set(node.id, node);
    for (const value of graph.edges) edge(value);
    records.push(...graph.records);
    const owners = new Map<string, { id: string; engineId: string | null }>(
      graph.collections.map(({ path, objectId }) => [
        path,
        { id: `collection:${path}`, engineId: objectId },
      ]),
    );

    const datasetIds = new Map<string, string>();
    const descriptors = capped(
      files
        .map((file) => file.path)
        .filter(
          (path) =>
            isDatasetDescriptor(path) && !isSharedWithMePath(path) && !path.startsWith(".dohc/"),
        )
        .sort(byText),
      CONNECTION_LIMITS.datasets,
    );
    const definitions = await eachLimited(descriptors, (path) =>
      readText(path)
        .then((text) =>
          text === null ? null : parseDatasetDefinition(JSON.parse(text), { descriptorPath: path }),
        )
        .catch(() => null),
    );
    descriptors.forEach((path, index) => {
      const definition = definitions[index];
      const folder = posix.dirname(path);
      const id = `dataset:${path}`;
      nodes.set(id, {
        id,
        kind: "dataset",
        path,
        datasetId: definition?.datasetId ?? null,
        title: definition?.name ?? (folder === "." ? "dataset.json" : posix.basename(folder)),
        firstTableId: definition?.tables[0]?.tableId ?? null,
      });
      if (definition) datasetIds.set(definition.datasetId, id);
      if (!owners.has(folder)) owners.set(folder, { id, engineId: definition?.datasetId ?? null });
    });

    const groupNode = (name: string) => {
      const channels = groups.filter((group) => group.kind === "channel");
      const bySlug = channels.find((group) => group.slug === name);
      const named = bySlug ? [bySlug] : channels.filter((group) => group.name === name);
      if (named.length !== 1) return null;
      const id = `group:${named[0]!.id}`;
      nodes.set(id, { id, kind: "group", channelId: named[0]!.id, title: named[0]!.name });
      return id;
    };
    const ownerFolders = [...owners.keys()].filter(
      (folder) => folder !== "." && shas.has(join(folder, "automations.yaml")),
    );
    const automationFiles = await eachLimited(ownerFolders, async (folder) => ({
      folder,
      text: await readText(join(folder, "automations.yaml")).catch(() => null),
    }));
    for (const { folder, text } of automationFiles) {
      const owner = owners.get(folder)!;
      const parsed = text === null || owner.engineId === null ? null : parseAutomationsFile(text);
      if (parsed?.status !== "read") continue;
      for (const entry of parsed.entries) {
        if (entry.status !== "valid") continue;
        const automation = entry.automation;
        const engineId = collectionAutomationId(owner.engineId!, automation.id);
        const id = `automation:${engineId}`;
        nodes.set(id, {
          id,
          kind: "automation",
          path: join(folder, "automations.yaml"),
          automationId: engineId,
          title: automation.name,
          enabled: automation.enabled,
        });
        const trigger =
          automation.when.kind === "group-message" ? groupNode(automation.when.group) : owner.id;
        if (trigger) edge({ source: trigger, target: id, kind: "automation-trigger" });
        const steps = stepsInOrder(automation);
        const bound = new Map(
          steps.flatMap(({ step }) =>
            step.kind === "find" || (step.kind === "add-record" && step.as !== null)
              ? [[step.as, step.collection] as const]
              : [],
          ),
        );
        for (const { step } of steps) {
          const collection =
            step.kind === "set"
              ? step.records === null
                ? null
                : (bound.get(step.records) ?? null)
              : step.kind === "add-record" || step.kind === "find" || step.kind === "invoke"
                ? step.collection
                : undefined;
          const target =
            step.kind === "post"
              ? groupNode(step.group)
              : collection === undefined
                ? null
                : owners.get(collection ?? folder)?.id;
          if (target) edge({ source: id, target, kind: "automation-action" });
        }
        for (const file of codeFilesOf(automation, folder))
          edge({ source: id, target: posix.normalize(file), kind: "automation-runs-file" });
      }
    }

    const apps = capped(
      (await deps.apps(workspace))
        .filter((app) => !isSharedWithMePath(app.root) && !app.root.startsWith(".dohc/"))
        .sort((a, b) => byText(a.root, b.root)),
      CONNECTION_LIMITS.apps,
    );
    const manifests = await eachLimited(apps, (app) =>
      readText(join(app.root, "app.publish.json"))
        .then((text) =>
          text === null
            ? null
            : parseAppPublicationDeclaration(new TextEncoder().encode(text), app.root, {
                folder: app.sourceFiles,
              }),
        )
        .catch(() => null),
    );
    apps.forEach((app, index) => {
      const id = `app:${app.root}`;
      nodes.set(id, {
        id,
        kind: "app",
        path: app.root,
        title: app.title,
        entryPath: app.entryPath,
      });
      const approval = approvals.find((entry) => entry.appRoot === app.root);
      const manifest = manifests[index];
      const unchanged = approval?.manifestSha256 === shas.get(join(app.root, "app.publish.json"));
      const approved = (approval?.targets ?? []).map((target) =>
        target.startsWith("dataset-id:")
          ? datasetIds.get(target.slice("dataset-id:".length))
          : target,
      );
      const requested = [
        ...(manifest?.collection ? [`collection:${manifest.collection.collectionPath}`] : []),
        ...[
          ...(manifest?.dataset ? [manifest.dataset] : []),
          ...(manifest?.datasets ?? []).map((entry) => entry.reference),
        ].flatMap((reference) =>
          reference.datasetPath === undefined
            ? (datasetIds.get(reference.datasetId) ?? [])
            : [`dataset:${reference.datasetPath}`],
        ),
      ].filter((target) => nodes.has(target) && !(unchanged && approved.includes(target)));
      for (const node of approved)
        if (node && nodes.has(node) && !requested.includes(node))
          edge({ source: id, target: node, kind: "app-uses-data", approval: "approved" });
      for (const target of requested)
        edge({ source: id, target, kind: "app-uses-data", approval: "requested" });
    });

    const value = finished({
      nodes: [...nodes.values()],
      edges: [...edges.values()],
      records,
      complete,
      mountsCovered,
    });
    if (!graph.failed) cache.set(workspaceId, { key, value });
    return value;
  }

  return {
    async connections(workspace: W): Promise<LinksConnectionsResult> {
      const share = shareViewIsPresent(workspace.shareView)
        ? deps.receivedCollections(workspace)
        : undefined;
      if (share === null) return SHARE_OMITTED_CONNECTIONS;
      const result = share
        ? await deps.withAdapter(share.workspace, async (adapter) => {
            const { nodes, edges, records, complete } = await collectionGraph(
              adapter,
              share.selected,
            );
            const mountsCovered = !workspace.shareMounts?.length;
            return finished({ nodes, edges, records, complete, mountsCovered });
          })
        : await deps.withAdapter(workspace, (adapter) => read(workspace, adapter));
      if (!result) throw new Error("Workspace engine is unavailable.");
      return result;
    },
  };
}
