import { HOVER_INTENT_MS } from "../reducedMotion";
import {
  createContext,
  Fragment,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { extractChatWorkReferenceTokens } from "@dohc/workspace-contracts/chat-mentions";
import { fileDisplayName, fileKindForPath } from "@dohc/workspace-contracts/kinds";
import type { WorkReferenceOpen, WorkReferenceView } from "@dohc/workspace-contracts/links";
import type { ComposerFile } from "@dohc/workspace-contracts/chat-draft";
import type { CurrentWorkTarget } from "../../ipc/bridgeContract";
import { isTransientPeekReadError } from "../../ipc/errorWords";
import { bridge } from "../bridge";
import { basenameOf, dirnameOf } from "../path";
import {
  display,
  isGeneratedRecordIdField,
  parsePage,
  supportsInput,
  transactionalDescription,
  type TransactionalField,
  type TransactionalRow,
} from "../transactionalCollectionModel";
import { recordTitle } from "../transactionalVisualQueries";
import { KindGlyph, ObjectGlyph, type ObjectKind } from "../ui/KindGlyph";
import { PeekCard } from "../ui/PeekCard";
import { Ref } from "../ui/Ref";
import type { OpenIn } from "../ui/middleClick";
import { useReopenKey } from "../documentVersionKey";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useShownWorkspaceId, useWorkspaceSession } from "../workspace/workspaceSession";
import {
  collectionDisplayName,
  extractMarkdownPeek,
  formatDeclaredCollections,
  frontmatterValueMap,
  MAX_PEEK_COLLECTIONS,
  PeekLoading,
  PeekReadError,
  PeekRecordContent,
  PeekUnavailable,
  summarizeRecordFields,
  summarizeTransactionalRecord,
  useTransientPeekError,
  type PeekFieldRow,
} from "./peekSummary";

// The work links in a window's chat messages, `@[work:REF]`: what each one
// names, asked of main in batches, and how one opens. A link is read again
// when it is opened, so a click never follows a rename it has not seen. Only
// the newest click opens, and a click that cannot be read says so. A link
// keeps the answer to its newest read. One store
// serves one workspace; the shell makes a new one when its workspace
// changes, and an answer for the old one is dropped.
type LinkView = WorkReferenceView & { fileRevision?: string };
type FileRevision = (path: string) => string;

export interface WorkReferenceLinks {
  readonly scope: string;
  view(reference: string): LinkView | undefined;
  want(reference: string): void;
  subscribe(listener: () => void): () => void;
  open(reference: string, openIn?: OpenIn): Promise<void>;
  openTarget(target: WorkReferenceOpen): boolean;
  describeOne(reference: string): Promise<WorkReferenceView | null>;
  isCollectionFolder(folder: string): boolean;
}

export const WorkReferences = createContext<WorkReferenceLinks | null>(null);
// A question can show a link where it was mentioned, without opening a widget or warming the Room's cache.
export const WorkRefDisclosure = createContext<((reference: string) => ReactNode) | null>(null);

// A chat or file can be renamed or deleted after its link was read, so a link
// shown again after this long is read again.
const FRESH_MS = 30_000;
// What a link names can arrive by sync after the link shows, so a link read
// as unavailable is read again while it shows.
const UNAVAILABLE_FRESH_MS = 10_000;
const BATCH = 64;

export interface WorkReferenceHandlers {
  open(target: WorkReferenceOpen, openIn?: OpenIn, reference?: string): boolean | void;
  failed(error: unknown, retry: () => void): void;
  isCollectionFolder?: (folder: string) => boolean;
}

type LinkStore = WorkReferenceLinks & {
  updateFiles(revision: FileRevision | undefined): void;
  dispose(): void;
};

export function createWorkReferenceLinks(
  workspaceId: string,
  handlers: WorkReferenceHandlers,
  describe = async (references: string[]) =>
    (await bridge().describeWorkReferences({ workspaceId, references })).links,
  scope = "0",
): LinkStore {
  let currentRevision: FileRevision | undefined;
  const views = new Map<string, { view: LinkView; at: number }>();
  const queued = new Set<string>();
  const asking = new Map<string, string[]>();
  const listeners = new Set<() => void>();
  // The newest read of each link, so an older answer cannot replace a newer one.
  const newest = new Map<string, number>();
  let reads = 0;
  let scheduled = false;
  let disposed = false;
  let latestOpen = 0;

  function queue(reference: string) {
    queued.add(reference);
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(flush);
  }

  function read(references: string[]) {
    const revision = currentRevision;
    const at = ++reads;
    for (const reference of references) newest.set(reference, at);
    return describe(references).then((answer) => {
      if (disposed) return answer;
      const now = Date.now();
      for (const view of answer) {
        if (newest.get(view.reference) !== at) continue;
        if (revision && view.open?.to === "file") {
          const fileRevision = revision(view.open.path);
          if (fileRevision !== currentRevision?.(view.open.path)) {
            queue(view.reference);
            continue;
          }
          views.set(view.reference, { view: { ...view, fileRevision }, at: now });
        } else views.set(view.reference, { view, at: now });
      }
      for (const listener of listeners) listener();
      return answer;
    });
  }

  function flush() {
    scheduled = false;
    const references = [...queued];
    queued.clear();
    for (let at = 0; at < references.length && !disposed; at += BATCH) {
      const batch = references.slice(at, at + BATCH);
      for (const reference of batch) asking.set(reference, batch);
      // A failed read leaves the link as it was; a link that still shows asks again.
      void read(batch)
        .catch(() => {})
        .finally(() => {
          // A move during the read can already have started a newer batch.
          for (const reference of batch)
            if (asking.get(reference) === batch) asking.delete(reference);
        });
    }
  }

  const links: LinkStore = {
    scope: `${workspaceId}:${scope}`,
    updateFiles(revision) {
      if (currentRevision === revision) return;
      currentRevision = revision;
      for (const listener of listeners) listener();
    },
    view(reference) {
      const view = views.get(reference)?.view;
      // Two files can trade names between directory listings. Never fetch a
      // new thumbnail with the path from an older resolution of the link.
      if (view?.open?.to === "file" && view.fileRevision !== currentRevision?.(view.open.path))
        return undefined;
      return view;
    },
    want(reference) {
      const known = views.get(reference);
      const fresh =
        known &&
        links.view(reference) &&
        Date.now() - known.at < (known.view.kind === null ? UNAVAILABLE_FRESH_MS : FRESH_MS);
      if (disposed || fresh || asking.has(reference) || queued.has(reference)) return;
      queue(reference);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async open(reference, openIn) {
      if (disposed) return;
      const ticket = ++latestOpen;
      let answer: WorkReferenceView[];
      try {
        answer = await read([reference]);
      } catch (error) {
        if (!disposed && ticket === latestOpen)
          handlers.failed(error, () => void links.open(reference, openIn));
        return;
      }
      const target = answer.find((view) => view.reference === reference)?.open;
      if (!disposed && ticket === latestOpen && target) {
        // A record opens in its own widget. Don't redirect a nearby table to it too.
        handlers.open(target, openIn, reference);
      }
    },
    openTarget(target) {
      if (disposed) return false;
      return handlers.open(target) !== false;
    },
    async describeOne(reference) {
      if (disposed) return null;
      const answer = await describe([reference]);
      if (disposed) return null;
      return answer.find((view) => view.reference === reference) ?? null;
    },
    isCollectionFolder: (folder) => handlers.isCollectionFolder?.(folder) ?? false,
    dispose() {
      disposed = true;
      listeners.clear();
    },
  };
  return links;
}

export function useWorkReferenceLinks(
  workspaceId: string,
  handlers: WorkReferenceHandlers,
  versionEpoch = 0,
  // An open list stays mounted across renames. Retire cached labels and
  // in-flight lookups when its stable directory listing changes.
  fileListing?: readonly unknown[],
  fileRevision?: FileRevision,
): WorkReferenceLinks {
  const latest = useRef(handlers);
  latest.current = handlers;
  const links = useMemo(
    () =>
      createWorkReferenceLinks(
        workspaceId,
        {
          open: (...args) => latest.current.open(...args),
          failed: (error, retry) => latest.current.failed(error, retry),
          isCollectionFolder: (folder) => latest.current.isCollectionFolder?.(folder) ?? false,
        },
        undefined,
        String(versionEpoch),
      ),
    [workspaceId, versionEpoch, fileListing],
  );
  useLayoutEffect(() => links.updateFiles(fileRevision), [links, fileRevision]);
  useEffect(() => () => links.dispose(), [links]);
  return links;
}

const noLinks = () => () => {};

// Use the addresses already resolved for the draft's chips, including after a
// move between the side pane and a tab. Two records can have the same label.
export function useDraftHasTarget(files: readonly ComposerFile[], target?: CurrentWorkTarget) {
  const links = useContext(WorkReferences);
  return useSyncExternalStore(
    target && files.length && links ? links.subscribe : noLinks,
    () =>
      !!target &&
      files.some((file) => {
        if (!("reference" in file)) return false;
        const open = links?.view(file.reference)?.open;
        return target.kind === "app" || target.kind === "file"
          ? open?.to === target.kind && open.path === target.path
          : open?.to === "data" &&
              open.datasetId === target.expectedDatasetId &&
              open.tableId === target.tableId &&
              open.recordId === target.recordId;
      }),
  );
}

const OBJECT_KINDS: Partial<Record<NonNullable<WorkReferenceView["kind"]>, ObjectKind>> = {
  chat: "group",
  thread: "chat",
  message: "chat",
  app: "app",
  collection: "collection",
  data: "collection",
};

const FALLBACK_NAMES: Partial<Record<NonNullable<WorkReferenceView["kind"]>, string>> = {
  chat: "Chat",
  thread: "Thread",
  message: "Message",
  app: "App",
  data: "Collection",
};

const PEEKABLE_KINDS = new Set<NonNullable<WorkReferenceView["kind"]>>([
  "file",
  "record",
  "app",
  "data",
]);

type WorkRefPeekData =
  | { status: "unavailable" }
  | { status: "label"; title: string }
  | { status: "file"; title: string; subtitle: string; excerpt: string; path: string }
  | {
      status: "record";
      name: string;
      collectionName: string;
      fields: PeekFieldRow[];
      excerpt: string;
      hint?: string;
    }
  | { status: "dataCollection"; name: string; folder: string; fieldNames: string[] }
  | { status: "app"; title: string; origin: string; folder: string; collections: string[] };

// The expanded record can show long conditions and fields beyond the three in a hover summary.
function expandedRecord(visibleFields: TransactionalField[], row: TransactionalRow) {
  const title = recordTitle(row, visibleFields);
  const titleField = visibleFields.find(
    (field) => field.type === "text" && row.values[field.fieldId] === title,
  );
  const fields: PeekFieldRow[] = [];
  for (const field of visibleFields) {
    if (field === titleField || !supportsInput(field)) continue;
    const raw = row.values[field.fieldId];
    const value = typeof raw === "boolean" ? (raw ? "Yes" : "No") : display(raw);
    if (value.trim()) fields.push({ label: field.name, value });
  }
  return { name: title ?? "Record", fields };
}

export function WorkRefPeekBody(
  props: {
    workspaceId: string;
    reference: string;
  } & ({ links: WorkReferenceLinks; inline?: false } | { inline: true; links?: never }),
) {
  const { workspaceId, reference, links } = props;
  const session = useWorkspaceSession();
  const reopenKey = useReopenKey(workspaceId);
  const queryKey = JSON.stringify([workspaceId, links?.scope, reopenKey, reference]);
  const query = useWorkspaceQuery<WorkRefPeekData>(session, {
    key: queryKey,
    load: async (signal) => {
      const fresh = links
        ? await links.describeOne(reference)
        : (
            await bridge().describeWorkReferences({ workspaceId, references: [reference] })
          ).links.find((view) => view.reference === reference);
      if (signal.aborted || !fresh || fresh.kind === null || !fresh.open) {
        return { status: "unavailable" };
      }
      if (fresh.kind === "file" || fresh.kind === "record") {
        if (fresh.open.to !== "file") return { status: "unavailable" };
        const path = fresh.open.path;
        const folder = dirnameOf(path);
        const fileKind = fileKindForPath(path);
        const fallback = fileDisplayName(path);
        const subtitle = folder || fileKind.name;
        if (fresh.kind === "file" && fileKind.displayKind !== "markdown") {
          return { status: "file", title: fallback, subtitle, excerpt: "", path };
        }
        const isRecord =
          fresh.kind === "record" || (folder !== "" && links?.isCollectionFolder(folder));
        const [read, collection] = await Promise.all([
          bridge().readWorkspaceText({
            workspaceId,
            relativePath: path,
            ...(fresh.versionId ? { expectedVersionId: fresh.versionId } : {}),
          }),
          isRecord && folder
            ? bridge()
                .getCollection({ workspaceId, collectionPath: folder })
                .catch((error: unknown) => {
                  if (props.inline || isTransientPeekReadError(error)) throw error;
                  return null;
                })
            : Promise.resolve(null),
        ]);
        if (signal.aborted || !read) return { status: "unavailable" };
        const { title, excerpt, meta } = extractMarkdownPeek(read.text, fallback);
        if (fresh.kind === "file" && !collection) {
          return { status: "file", title, subtitle, excerpt, path };
        }
        const collectionName = collection
          ? collectionDisplayName(collection.schema, folder)
          : basenameOf(folder) || "Collection";
        const fields = collection
          ? summarizeRecordFields(collection.schema, frontmatterValueMap(meta))
          : [];
        return { status: "record", name: title, collectionName, fields, excerpt };
      }
      if (fresh.kind === "app") {
        if (fresh.open.to !== "app") return { status: "unavailable" };
        const folder = fresh.open.path;
        const site = await bridge().getSitePackage({
          workspaceId,
          path: folder,
          includeDeclaredCollections: true,
          ...(fresh.versionId ? { expectedVersionId: fresh.versionId } : {}),
        });
        if (signal.aborted || !site || site.root !== folder) return { status: "unavailable" };
        return {
          status: "app",
          title: site.title,
          origin: site.authority.kind === "share" ? "Shared app" : "Workspace app",
          folder,
          collections: formatDeclaredCollections(site.declaredCollections),
        };
      }
      if (fresh.kind === "data" && fresh.open.to === "data" && fresh.open.datasetPath) {
        const { datasetPath, tableId, datasetId, recordId } = fresh.open;
        const described = await bridge().dataset({
          workspaceId,
          datasetPath,
          expectedDatasetId: datasetId,
          action: "describe",
        });
        if (
          signal.aborted ||
          described.kind !== "description" ||
          described.dataset.archived ||
          described.dataset.datasetId !== datasetId
        )
          return { status: "unavailable" };
        const model = transactionalDescription(described.dataset);
        const table = model.tables.find((candidate) => candidate.tableId === tableId);
        if (!table) return { status: "unavailable" };
        const reads = model.operations.filter(
          (op) => op.tableId === table.tableId && op.kind === "read" && op.readOnly,
        );
        const pk = table.primaryKeyFieldId;
        const readOp = (pk ? reads.find((op) => op.fieldIds.includes(pk)) : undefined) ?? reads[0];
        if (!readOp) return { status: "unavailable" };
        const visibleFields = table.fields.filter(
          (f) => readOp.fieldIds.includes(f.fieldId) && !isGeneratedRecordIdField(f),
        );
        const folder = dirnameOf(datasetPath);
        if (recordId === undefined) {
          return {
            status: "dataCollection",
            name: table.name,
            folder,
            fieldNames: visibleFields.slice(0, 3).map((f) => f.name),
          };
        }
        if (!pk || !readOp.fieldIds.includes(pk)) {
          if (props.inline) return { status: "unavailable" };
          return {
            status: "record",
            name: table.name,
            collectionName: folder || "Collection",
            fields: [],
            excerpt: "",
            hint: "Open to view details",
          };
        }
        const invoked = await bridge().dataset({
          workspaceId,
          datasetPath,
          expectedDatasetId: model.datasetId,
          action: "invoke",
          revision: model.revision,
          revisionSha256: model.revisionSha256,
          operationId: readOp.operationId,
          input: { limit: 1, filters: [{ fieldId: pk, value: recordId }] },
          idempotencyKey: crypto.randomUUID(),
        });
        if (signal.aborted || invoked.kind !== "invoked") return { status: "unavailable" };
        const row = parsePage(invoked.result, readOp.fieldIds, 1).rows.find(
          (candidate) => candidate.id === recordId,
        );
        if (!row) return { status: "unavailable" };
        return {
          status: "record",
          ...(props.inline
            ? expandedRecord(visibleFields, row)
            : summarizeTransactionalRecord(visibleFields, row)),
          collectionName: table.name,
          excerpt: "",
        };
      }
      if (!PEEKABLE_KINDS.has(fresh.kind) && fresh.label.trim()) {
        return { status: "label", title: fresh.label };
      }
      return { status: "unavailable" };
    },
  });

  const transientError = useTransientPeekError(queryKey, query);
  if (transientError) {
    return <PeekReadError retrying={query.pending} onRetry={() => void query.retry()} />;
  }
  if (query.pending && !query.value) return <PeekLoading />;
  const data = query.value;
  if (!data || query.error || data.status === "unavailable") {
    return <PeekUnavailable message="This work is not available in this workspace." />;
  }
  if (data.status === "label") return <span>{data.title}</span>;
  if (data.status === "file") {
    return (
      <>
        <span className="inline-flex items-center gap-1.5 font-medium text-ink">
          <KindGlyph kind={fileKindForPath(data.path)} size={12} className="text-muted" />
          <span className="truncate">{data.title}</span>
        </span>
        <span className="truncate text-subtle">{data.subtitle}</span>
        {data.excerpt ? (
          <span className="mt-0.5 line-clamp-2 text-muted">{data.excerpt}</span>
        ) : null}
      </>
    );
  }
  if (data.status === "record") {
    return (
      <PeekRecordContent
        name={data.name}
        collectionName={data.collectionName}
        fields={data.fields}
        excerpt={data.excerpt}
        hint={data.hint}
      />
    );
  }
  if (data.status === "dataCollection") {
    return (
      <>
        <span className="inline-flex items-center gap-1.5 font-medium text-ink">
          <ObjectGlyph kind="collection" size={12} className="text-muted" />
          <span className="truncate">{data.name}</span>
        </span>
        {data.folder && data.folder !== data.name ? (
          <span className="truncate text-subtle">{data.folder}</span>
        ) : null}
        {data.fieldNames.length > 0 ? (
          <span className="truncate text-muted">{data.fieldNames.join(", ")}</span>
        ) : null}
      </>
    );
  }
  const visibleCollections = data.collections.slice(0, MAX_PEEK_COLLECTIONS);
  const hiddenCollections = data.collections.length - visibleCollections.length;
  return (
    <>
      <span className="inline-flex items-center gap-1.5 font-medium text-ink">
        <ObjectGlyph kind="app" size={12} className="text-muted" />
        <span className="truncate">{data.title}</span>
      </span>
      <span className="text-muted">{data.origin}</span>
      {data.folder && data.folder !== data.title ? (
        <span className="truncate text-subtle">{data.folder}</span>
      ) : null}
      {visibleCollections.length > 0 ? (
        <span className="mt-0.5 flex flex-col gap-0.5">
          {visibleCollections.map((collection) => (
            <span key={collection} className="inline-flex items-center gap-1.5 text-muted">
              <ObjectGlyph kind="collection" size={12} className="shrink-0 text-subtle" />
              <span className="truncate">{collection}</span>
            </span>
          ))}
          {hiddenCollections > 0 ? (
            <span className="text-subtle">+{hiddenCollections} more</span>
          ) : null}
        </span>
      ) : null}
    </>
  );
}

// One work link, as the chip a file link shows. It opens what it names
// unless `interactive` is false, as inside another link or a row that is
// already a button. A link this workspace cannot show reads as unavailable;
// one still being read opens once it is read.
export function WorkRef(props: { reference: string; interactive: boolean; testId?: string }) {
  const disclose = useContext(WorkRefDisclosure);
  if (props.interactive && disclose) return disclose(props.reference);
  return <WorkRefChip {...props} />;
}

export function useWorkReferenceView(links: WorkReferenceLinks | null, reference: string) {
  const view = useSyncExternalStore(links?.subscribe ?? noLinks, () => links?.view(reference));
  const missing = !view;
  useEffect(() => links?.want(reference), [links, reference, missing]);
  // A link not yet read, or read as unavailable, is read again while it
  // shows, counted from its last answer.
  const settled = view !== undefined && view.kind !== null;
  useEffect(() => {
    if (!links || settled) return;
    const timer = setInterval(() => links.want(reference), UNAVAILABLE_FRESH_MS);
    return () => clearInterval(timer);
  }, [links, reference, settled, view]);
  return view;
}

function WorkRefChip(props: { reference: string; interactive: boolean; testId?: string }) {
  const links = useContext(WorkReferences);
  const workspaceId = useShownWorkspaceId();
  const view = useWorkReferenceView(links, props.reference);
  const testId = props.testId ? `${props.testId}-work-link` : undefined;
  const onOpen =
    props.interactive && links
      ? (...openIn: [OpenIn?]) => void links.open(props.reference, ...openIn)
      : undefined;
  if (!view || view.kind === null) {
    return (
      <Ref
        path=""
        title={view ? "Unavailable" : "Link"}
        objectKind="chat"
        missing={view !== undefined}
        testId={testId}
        {...(view ? {} : { label: "Open link", onOpen })}
      />
    );
  }
  const objectKind = OBJECT_KINDS[view.kind];
  // A data Collection's label is its folder, when this workspace has it.
  const named = view.kind === "data" && view.label !== "";
  const opensPath =
    view.kind === "file" ||
    view.kind === "record" ||
    view.kind === "app" ||
    view.kind === "collection" ||
    named;
  const place =
    (opensPath ? basenameOf(view.label) : view.label.trim()) || FALLBACK_NAMES[view.kind] || "";
  const name =
    view.open?.to === "data" && view.open.recordId !== undefined ? `Record in ${place}` : place;
  const canPeek =
    props.interactive &&
    links !== null &&
    workspaceId !== null &&
    view.open !== null &&
    PEEKABLE_KINDS.has(view.kind);
  const renderRef = (ariaDescribedBy?: string) => (
    <Ref
      path={opensPath ? view.label : ""}
      {...(opensPath && view.kind !== "collection" && !named ? {} : { title: name })}
      {...(objectKind ? { objectKind } : {})}
      label={`Open ${name}`}
      ariaDescribedBy={ariaDescribedBy}
      hideTitle={canPeek}
      testId={testId}
      onOpen={view.open ? onOpen : undefined}
    />
  );
  if (!canPeek) return renderRef();
  return (
    <PeekCard
      hoverDelayMs={HOVER_INTENT_MS}
      className="max-w-full min-w-0"
      cardTestId="work-ref-peek-card"
      content={() => (
        <WorkRefPeekBody
          key={links.scope}
          workspaceId={workspaceId}
          reference={props.reference}
          links={links}
        />
      )}
    >
      {({ descriptionId }) => renderRef(descriptionId)}
    </PeekCard>
  );
}

// Text with its work links shown as chips. They do not open in a row that is
// already a button, such as a post card.
export function WorkLinkText(props: { text: string; interactive: boolean; testId?: string }) {
  const tokens = extractChatWorkReferenceTokens(props.text);
  if (tokens.length === 0) return <>{props.text}</>;
  let at = 0;
  return (
    <>
      {tokens.map((token) => {
        const before = props.text.slice(at, token.start);
        at = token.end;
        return (
          <Fragment key={token.start}>
            {before}
            <WorkRef
              reference={token.reference}
              interactive={props.interactive}
              testId={props.testId}
            />
          </Fragment>
        );
      })}
      {props.text.slice(at)}
    </>
  );
}
