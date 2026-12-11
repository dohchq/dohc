import { chatWords } from "@dohc/interface-words/notices";
import { workspaceWords } from "@dohc/interface-words/workspace";
import { PHONE_WORK_REFERENCE_BATCH } from "@dohc/workspace-contracts/phone-reads";
import { useRouter } from "expo-router";
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { Text } from "react-native";
import { useAccountStores } from "../account/AccountProvider";
import type { ServerClient } from "../server/client";
import { views } from "../server/workspaceData";
import { readWorkReferences, type WorkDestination } from "../server/workspaceReads";
import type { Theme } from "../theme";
import { useView } from "../workspace/useView";
import { FileChip } from "./MessageFiles";

// The work links, `@[work:REF]`, in a conversation's messages: each asks the server where it opens, gathered into one
// read for the chips that mount together, and kept for as long as the desktop keeps its own.

/** How long an answer stands before a chip that mounts again asks again: the desktop chat's own times. */
const FOUND_MS = 30_000;
const UNAVAILABLE_MS = 10_000;
/** Chips that mount within this of each other share one read. */
const GATHER_MS = 50;

interface Answer {
  readonly destination: WorkDestination;
  readonly atMs: number;
}

interface WorkLinks {
  answer(reference: string): WorkDestination | undefined;
  /** Asks for the reference unless an answer stands or a read for it is on its way. */
  need(reference: string): void;
  close(): void;
}

/** One workspace's work links for one sign-in. Closing it drops every answer still on its way. */
function createWorkLinks(
  client: ServerClient,
  workspaceId: string,
  isCurrent: () => boolean,
  changed: () => void,
): WorkLinks {
  const answers = new Map<string, Answer>();
  const queued = new Set<string>();
  const asking = new Set<string>();
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const settle = (batch: readonly string[], found: Readonly<Record<string, WorkDestination>>) => {
    const atMs = Date.now();
    for (const reference of batch) {
      asking.delete(reference);
      answers.set(reference, { destination: found[reference] ?? null, atMs });
    }
    changed();
  };
  const flush = () => {
    timer = null;
    const batch = [...queued].slice(0, PHONE_WORK_REFERENCE_BATCH);
    for (const reference of batch) {
      queued.delete(reference);
      asking.add(reference);
    }
    if (queued.size > 0) timer = setTimeout(flush, GATHER_MS);
    readWorkReferences(client, workspaceId, batch, controller.signal).then(
      (found) => {
        if (!controller.signal.aborted && isCurrent()) settle(batch, found);
      },
      // A read that failed shows the links as unavailable until a chip that mounts again asks again.
      () => {
        if (!controller.signal.aborted && isCurrent()) settle(batch, {});
      },
    );
  };
  return {
    answer: (reference) => answers.get(reference)?.destination,
    need(reference) {
      const kept = answers.get(reference);
      const standsMs = kept?.destination ? FOUND_MS : UNAVAILABLE_MS;
      if ((kept && Date.now() - kept.atMs < standsMs) || asking.has(reference)) return;
      queued.add(reference);
      timer ??= setTimeout(flush, GATHER_MS);
    },
    close() {
      controller.abort();
      if (timer !== null) clearTimeout(timer);
    },
  };
}

const Links = createContext<{ readonly links: WorkLinks; readonly version: number } | null>(null);

/** The open workspace's work links, for the conversation inside it. */
export function WorkLinksProvider({ children }: { children: ReactNode }) {
  const { signIn, data } = useAccountStores();
  const [links, setLinks] = useState<WorkLinks | null>(null);
  const [version, setVersion] = useState(0);
  const workspaceId = data?.workspaceId ?? null;
  const instance = data?.instance ?? null;
  useEffect(() => {
    if (!signIn || workspaceId === null || instance === null) return;
    const next = createWorkLinks(
      signIn.client,
      workspaceId,
      () => signIn.isCurrent(),
      () => setVersion((count) => count + 1),
    );
    setLinks(next);
    return () => {
      next.close();
      setLinks(null);
    };
  }, [signIn, workspaceId, instance]);
  const value = useMemo(() => (links ? { links, version } : null), [links, version]);
  return <Links.Provider value={value}>{children}</Links.Provider>;
}

const muted = (theme: Theme) => ({ fontWeight: "500" as const, color: theme.muted });

/** A work link in a message's words, as its name, which opens what it names. Outside a conversation, it's only a word. */
export function WorkChip({
  reference,
  theme,
  interactive = true,
}: {
  reference: string;
  theme: Theme;
  interactive?: boolean;
}) {
  const context = useContext(Links);
  const links = context?.links ?? null;
  useEffect(() => links?.need(reference), [links, reference]);
  const destination = links?.answer(reference);
  if (destination === undefined)
    return <Text style={muted(theme)}>{` ${chatWords.workLink} `}</Text>;
  if (destination === null)
    return <Text style={muted(theme)}>{` ${chatWords.workLinkUnavailable} `}</Text>;
  if (destination.kind === "file")
    return (
      <FileChip
        file={{ path: destination.path }}
        theme={theme}
        {...(interactive ? {} : { interactive })}
      />
    );
  if (destination.kind === "chat")
    return <Text style={muted(theme)}>{` ${chatWords.workLinkChat} `}</Text>;
  return <Destination destination={destination} theme={theme} interactive={interactive} />;
}

function Destination({
  destination,
  theme,
  interactive,
}: {
  destination: Extract<
    NonNullable<WorkDestination>,
    { kind: "documentCollection" | "collection" | "thread" }
  >;
  theme: Theme;
  interactive: boolean;
}) {
  const router = useRouter();
  const { data } = useAccountStores();
  const collections = useView(destination.kind === "collection" ? views.collections : null).state
    .value;
  const name =
    destination.kind === "documentCollection"
      ? destination.path.slice(destination.path.lastIndexOf("/") + 1)
      : destination.kind === "collection"
        ? (collections?.find((each) => each.datasetId === destination.datasetId)?.name ??
          chatWords.workLinkCollection)
        : chatWords.workLinkThread;
  const open = () => {
    if (destination.kind === "documentCollection")
      router.push({ pathname: "/document-collection", params: { path: destination.path } });
    else if (destination.kind === "collection")
      router.push({
        pathname: "/collection",
        params: { id: destination.datasetId, table: destination.tableId },
      });
    else
      router.push({
        pathname: "/chat/[id]",
        params: {
          id: destination.threadId,
          thread: "1",
          ...(data ? { workspace: data.workspaceId } : {}),
          ...(destination.messageId ? { message: destination.messageId } : {}),
        },
      });
  };
  return (
    <Text
      {...(interactive
        ? {
            onPress: open,
            onLongPress: () => {},
            accessibilityRole: "link" as const,
            accessibilityLabel: workspaceWords.openFile(name),
          }
        : {})}
      style={{ fontWeight: "500", color: theme.ink, backgroundColor: theme.panel2 }}
    >
      {` ${name} `}
    </Text>
  );
}
