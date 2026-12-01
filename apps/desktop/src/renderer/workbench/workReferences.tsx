import {
  createContext,
  Fragment,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from "react";
import { extractChatWorkReferenceTokens } from "@dohc/workspace-contracts/chat-mentions";
import { fileDisplayName, fileKindForPath } from "@dohc/workspace-contracts/kinds";
import type { WorkReferenceOpen, WorkReferenceView } from "../../ipc/bridgeContract";
import { bridge } from "../bridge";
import { basenameOf, dirnameOf } from "../path";
import { KindGlyph, ObjectGlyph, type ObjectKind } from "../ui/KindGlyph";
import { PeekCard } from "../ui/PeekCard";
import { Ref } from "../ui/Ref";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useShownWorkspaceId, useWorkspaceSession } from "../workspace/workspaceSession";
import {
  collectionDisplayName,
  extractMarkdownPeek,
  frontmatterTitle,
  frontmatterValueMap,
  PeekLoading,
  PeekRecordContent,
  PeekUnavailable,
  summarizeRecordFields,
  type PeekFieldRow,
} from "./peekSummary";

// The work links in a window's chat messages, `@[work:REF]`: what each one
// names, asked of main in batches, and how one opens. A link is read again
// when it is opened, so a click never follows a rename it has not seen. Only
// the newest click opens, and a click that cannot be read says so. A link
// keeps the answer to its newest read. One store
// serves one workspace; the shell makes a new one when its workspace
// changes, and an answer for the old one is dropped.
export interface WorkReferenceLinks {
  view(reference: string): WorkReferenceView | undefined;
  want(reference: string): void;
  subscribe(listener: () => void): () => void;
  open(reference: string): Promise<void>;
  describeOne(reference: string): Promise<WorkReferenceView | null>;
}

export const WorkReferences = createContext<WorkReferenceLinks | null>(null);

// A chat or file can be renamed or deleted after its link was read, so a link
// shown again after this long is read again.
const FRESH_MS = 30_000;
// What a link names can arrive by sync after the link shows, so a link read
// as unavailable is read again while it shows.
const UNAVAILABLE_FRESH_MS = 10_000;
const BATCH = 64;

export interface WorkReferenceHandlers {
  open(target: WorkReferenceOpen): void;
  failed(error: unknown, retry: () => void): void;
}

export function createWorkReferenceLinks(
  workspaceId: string,
  handlers: WorkReferenceHandlers,
  describe = (references: string[]) => bridge().describeWorkReferences({ workspaceId, references }),
): WorkReferenceLinks & { dispose(): void } {
  const views = new Map<string, { view: WorkReferenceView; at: number }>();
  const queued = new Set<string>();
  const asking = new Set<string>();
  const listeners = new Set<() => void>();
  // The newest read of each link, so an older answer cannot replace a newer one.
  const newest = new Map<string, number>();
  let reads = 0;
  let scheduled = false;
  let disposed = false;
  let latestOpen = 0;

  function read(references: string[]) {
    const at = ++reads;
    for (const reference of references) newest.set(reference, at);
    return describe(references).then((answer) => {
      if (disposed) return answer;
      const now = Date.now();
      for (const view of answer)
        if (newest.get(view.reference) === at) views.set(view.reference, { view, at: now });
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
      for (const reference of batch) asking.add(reference);
      // A failed read leaves the link as it was; a link that still shows asks again.
      void read(batch)
        .catch(() => {})
        .finally(() => {
          for (const reference of batch) asking.delete(reference);
        });
    }
  }

  const links: WorkReferenceLinks & { dispose(): void } = {
    view: (reference) => views.get(reference)?.view,
    want(reference) {
      const known = views.get(reference);
      const fresh =
        known &&
        Date.now() - known.at < (known.view.kind === null ? UNAVAILABLE_FRESH_MS : FRESH_MS);
      if (disposed || fresh || asking.has(reference) || queued.has(reference)) return;
      queued.add(reference);
      if (scheduled) return;
      scheduled = true;
      queueMicrotask(flush);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async open(reference) {
      if (disposed) return;
      const ticket = ++latestOpen;
      let answer: WorkReferenceView[];
      try {
        answer = await read([reference]);
      } catch (error) {
        if (!disposed && ticket === latestOpen)
          handlers.failed(error, () => void links.open(reference));
        return;
      }
      const target = answer.find((view) => view.reference === reference)?.open;
      if (!disposed && ticket === latestOpen && target) handlers.open(target);
    },
    async describeOne(reference) {
      if (disposed) return null;
      const answer = await describe([reference]);
      if (disposed) return null;
      return answer.find((view) => view.reference === reference) ?? null;
    },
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
): WorkReferenceLinks {
  const latest = useRef(handlers);
  latest.current = handlers;
  const links = useMemo(
    () =>
      createWorkReferenceLinks(workspaceId, {
        open: (target) => latest.current.open(target),
        failed: (error, retry) => latest.current.failed(error, retry),
      }),
    [workspaceId],
  );
  useEffect(() => () => links.dispose(), [links]);
  return links;
}

const noLinks = () => () => {};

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

const PEEKABLE_KINDS = new Set<NonNullable<WorkReferenceView["kind"]>>(["file", "record", "app"]);

type WorkRefPeekData =
  | { status: "unavailable" }
  | { status: "file"; title: string; subtitle: string; excerpt: string; path: string }
  | {
      status: "record";
      name: string;
      collectionName: string;
      fields: PeekFieldRow[];
      excerpt: string;
    }
  | { status: "app"; title: string; origin: string; folder: string };

function WorkRefPeekBody(props: {
  workspaceId: string;
  reference: string;
  links: WorkReferenceLinks;
}) {
  const { workspaceId, reference, links } = props;
  const session = useWorkspaceSession();
  const query = useWorkspaceQuery<WorkRefPeekData>(session, {
    key: JSON.stringify([workspaceId, reference]),
    load: async (signal) => {
      const fresh = await links.describeOne(reference).catch(() => null);
      if (signal.aborted || !fresh || fresh.kind === null || !fresh.open) {
        return { status: "unavailable" };
      }
      if (fresh.kind === "file" || fresh.kind === "record") {
        const path = fresh.label;
        const folder = dirnameOf(path);
        const fileKind = fileKindForPath(path);
        const fallback = fileDisplayName(path);
        const subtitle = folder || fileKind.name;
        if (fresh.kind === "file" && fileKind.displayKind !== "markdown") {
          return { status: "file", title: fallback, subtitle, excerpt: "", path };
        }
        const [read, listed, directCollection] = await Promise.all([
          bridge()
            .readWorkspaceText({ workspaceId, relativePath: path })
            .catch(() => null),
          fresh.kind === "file" && folder
            ? bridge()
                .listCollections({ workspaceId })
                .catch(() => null)
            : Promise.resolve(null),
          fresh.kind === "record" && folder
            ? bridge()
                .getCollection({ workspaceId, collectionPath: folder })
                .catch(() => null)
            : Promise.resolve(null),
        ]);
        if (signal.aborted || !read) return { status: "unavailable" };
        const { title, excerpt, meta } = extractMarkdownPeek(read.text, fallback);
        const inCollection = Boolean(
          folder && listed?.collections.some((entry) => entry.path === folder),
        );
        if (fresh.kind === "file" && !inCollection) {
          return { status: "file", title, subtitle, excerpt, path };
        }
        const collection =
          fresh.kind === "record"
            ? directCollection
            : folder
              ? await bridge()
                  .getCollection({ workspaceId, collectionPath: folder })
                  .catch(() => null)
              : null;
        if (signal.aborted) return { status: "unavailable" };
        const name = frontmatterTitle(meta, fallback);
        const collectionName = collection
          ? collectionDisplayName(collection.schema, folder)
          : basenameOf(folder) || "Collection";
        const fields = collection
          ? summarizeRecordFields(collection.schema, frontmatterValueMap(meta))
          : [];
        return { status: "record", name, collectionName, fields, excerpt };
      }
      if (fresh.kind === "app") {
        const folder = fresh.open.to === "app" ? fresh.open.path : fresh.label;
        const site = await bridge()
          .getSitePackage({ workspaceId, path: folder })
          .catch(() => null);
        if (signal.aborted || !site || site.root !== folder) return { status: "unavailable" };
        return {
          status: "app",
          title: site.title,
          origin: site.authority.kind === "share" ? "Shared app" : "Workspace app",
          folder,
        };
      }
      return { status: "unavailable" };
    },
  });

  if (query.pending && !query.value) return <PeekLoading />;
  const data = query.value;
  if (!data || query.error || data.status === "unavailable") {
    return <PeekUnavailable message="This work is not available in this workspace." />;
  }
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
      />
    );
  }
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
    </>
  );
}

// One work link, as the chip a file link shows. It opens what it names
// unless `interactive` is false, as inside another link or a row that is
// already a button. A link this workspace cannot show reads as unavailable;
// one still being read opens once it is read.
export function WorkRef(props: { reference: string; interactive: boolean; testId?: string }) {
  const links = useContext(WorkReferences);
  const workspaceId = useShownWorkspaceId();
  const view = useSyncExternalStore(links?.subscribe ?? noLinks, () =>
    links?.view(props.reference),
  );
  useEffect(() => links?.want(props.reference), [links, props.reference]);
  // A link not yet read, or read as unavailable, is read again while it
  // shows, counted from its last answer.
  const settled = view !== undefined && view.kind !== null;
  useEffect(() => {
    if (!links || settled) return;
    const timer = setInterval(() => links.want(props.reference), UNAVAILABLE_FRESH_MS);
    return () => clearInterval(timer);
  }, [links, props.reference, settled, view]);
  const testId = props.testId ? `${props.testId}-work-link` : undefined;
  const onOpen = props.interactive && links ? () => void links.open(props.reference) : undefined;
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
  const name =
    (opensPath ? basenameOf(view.label) : view.label.trim()) || FALLBACK_NAMES[view.kind] || "";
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
      prefer="above"
      hoverDelayMs={180}
      cardTestId="work-ref-peek-card"
      content={() => (
        <WorkRefPeekBody workspaceId={workspaceId} reference={props.reference} links={links} />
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
