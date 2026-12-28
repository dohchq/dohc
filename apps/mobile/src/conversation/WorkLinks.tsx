import { threadRoute } from "../workspace/threadRoute";
import { chatWords } from "@dohc/interface-words/notices";
import { workspaceWords } from "@dohc/interface-words/workspace";
import { useRouter } from "expo-router";
import {
  createContext,
  useContext,
  useLayoutEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { Text } from "react-native";
import { useAccountStores } from "../account/AccountProvider";
import { documentCollectionName } from "../collections/documentCollectionName";
import { collectionRoute } from "../collections/collectionRoute";
import { views } from "../server/workspaceData";
import type { WorkDestination } from "../server/workspaceReads";
import type { Theme } from "../theme";
import { fileRoute } from "../workspace/fileRoute";
import { useView } from "../workspace/useView";
import { FileChip } from "./MessageFiles";
import { useVisible } from "./useVisible";
import { createWorkLinks, type WorkLinks } from "./workLinkAnswers";

const Links = createContext<{ links: WorkLinks; version: number; visible: boolean } | null>(null);

/** The open workspace's work links, for the conversation inside it. */
export function WorkLinksProvider({ children }: { children: ReactNode }) {
  const { signIn, data } = useAccountStores();
  const visible = useVisible();
  // The answers remember whose they are, so the render after a switch, before the effect closes them, shows none.
  const [made, setMade] = useState<{
    links: WorkLinks;
    signIn: typeof signIn;
    data: typeof data;
  } | null>(null);
  const [version, setVersion] = useState(0);
  useLayoutEffect(() => {
    if (!signIn || !data) return;
    const links = createWorkLinks(signIn, data, () => setVersion((count) => count + 1));
    setMade({ links, signIn, data });
    return () => {
      links.close();
      setMade(null);
    };
  }, [signIn, data]);
  const links = made && made.signIn === signIn && made.data === data ? made.links : null;
  const value = useMemo(
    () => (links ? { links, version, visible } : null),
    [links, version, visible],
  );
  return <Links.Provider value={value}>{children}</Links.Provider>;
}

/** A chip that opens nothing, padded as FileChip and Mention are. */
function Word({ word, theme }: { word: string; theme: Theme }) {
  return (
    <Text style={{ fontWeight: "500", color: theme.muted, backgroundColor: theme.panel2 }}>
      {`\u200A${word}\u200A`}
    </Text>
  );
}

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
  const active = context?.visible ? links : null;
  useLayoutEffect(() => active?.need(reference), [active, reference]);
  const destination = links?.answer(reference);
  if (destination === undefined) return <Word word={chatWords.workLink} theme={theme} />;
  if (destination === null || destination.kind === "app" || destination.kind === "record")
    return <Word word={chatWords.workLinkUnavailable} theme={theme} />;
  if (destination.kind === "file")
    return (
      <FileChip
        file={{ path: destination.path }}
        theme={theme}
        {...(interactive ? {} : { interactive })}
      />
    );
  if (destination.kind === "chat") return <Word word={chatWords.workLinkChat} theme={theme} />;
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
  const documentCollections = useView(
    destination.kind === "documentCollection" ? views.documentCollections : null,
  ).state.value;
  const name =
    destination.kind === "documentCollection"
      ? documentCollectionName(destination.path, documentCollections)
      : destination.kind === "collection"
        ? (collections?.find((each) => each.datasetId === destination.datasetId)?.name ??
          chatWords.workLinkCollection)
        : chatWords.workLinkThread;
  const open = () => {
    if (destination.kind === "documentCollection") {
      if (data) router.push(fileRoute("document-collection", data.workspaceId, destination.path));
    } else if (destination.kind === "collection") {
      if (data)
        router.push(collectionRoute(data.workspaceId, destination.datasetId, destination.tableId));
    } else
      router.push(
        threadRoute(
          data?.workspaceId ?? null,
          destination.threadId,
          destination.messageId ? { message: destination.messageId } : {},
        ),
      );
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
      {`\u200A${name}\u200A`}
    </Text>
  );
}
