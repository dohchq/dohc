import { useLatest } from "../useLatest";
import { useMounted } from "../useMounted";
import type { ServerProblemKind } from "@dohc/interface-words/account";
import { appWords } from "@dohc/interface-words/apps";
import { collectionWords } from "@dohc/interface-words/collections";
import { confirmWords } from "@dohc/interface-words/confirmations";
import { documentWords } from "@dohc/interface-words/documents";
import { noticesWords } from "@dohc/interface-words/notices";
import { sharingWords } from "@dohc/interface-words/sharing";
import { workspaceWords } from "@dohc/interface-words/workspace";
import type { FieldDefinition } from "@dohc/workspace-contracts/collection";
import type { LinkKind } from "@dohc/workspace-contracts/link-resolution";
import { File } from "expo-file-system";
import {
  Stack,
  useIsFocused,
  useLocalSearchParams,
  usePreventRemove,
  useRouter,
} from "expo-router";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Check, EllipsisVertical, MessageSquare } from "../icons";
import { Alert, Platform, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { KeyboardController, useKeyboardState } from "react-native-keyboard-controller";
import { PortalHost } from "react-native-teleport";
import { PageScrollTop } from "../../modules/page-scroll-top";
import { useAccountStores, useSignIn } from "../account/AccountProvider";
import { HeaderButton } from "../AndroidHeader";
import { useBackCloses } from "../backCloses";
import { choose } from "../confirm";
import { useShownWorkspaces } from "../chats/Workspaces";
import { PropertyEditorSheet } from "../collections/DocumentCollectionScreens";
import { useVisible } from "../conversation/useVisible";
import { copyText, useCopiedMark } from "../copy";
import { useFileLifecycle } from "../home/FileNameSheet";
import { pageTitle } from "../home/homeModel";
import { useShowToast } from "../notices/Toast";
import { openWebLink } from "../openWebLink";
import { createPictureCache } from "../server/pictureFiles";
import { shownProblem } from "../server/client";
import {
  canWriteFiles,
  isLifecycleManagedPath,
  newFileRequestId,
  parentFolder,
} from "../server/fileWrites";
import type { RecordValue } from "../server/phoneCollections";
import {
  documentCollectionWrites,
  readDocumentRecordLinks,
} from "../server/phoneDocumentCollections";
import { offerFileShareLink } from "../server/phoneShareLinks";
import { views } from "../server/workspaceData";
import { useTheme } from "../theme";
import { pressOpacity, ripple } from "../touch";
import { NoWorkspace, ScreenFailure, useWorkspaceGap } from "../workspace/ListStates";
import { withoutEarlierFile } from "../workspace/earlierFile";
import { fileRoute } from "../workspace/fileRoute";
import { useFeed, useKeptContentProblem, useProblemText, useView } from "../workspace/useView";
import { documentActions, exportMarkdownFile } from "./documentActions";
import { cachedEditorHtmlUri, editorHtmlUri, isOutOfSpace } from "./editorFile";
import { editorHost, editorPool, type TakenEditor } from "./editorPool";
import { FileCommentsSheet } from "./FileCommentsSheet";
import { createKeptPage, type KeptPageEdits } from "./keptPage";
import type { KeptPage } from "./pageDrafts";
import { createPageHost, pageMountKey, type HeldPageMount } from "./pageHost";
import { createPageImages } from "./pageImages";
import {
  canRetryRefusal,
  createPageLive,
  holdsForMutation,
  holdsMount,
  holdsPage,
  holdsUnsent,
  liveMark,
  type PageLiveState,
} from "./pageLive";
import { usePagePeople } from "./pagePeople";
import { resolvePageLink } from "./pageLinks";
import { addOpenPage } from "./openPages";
import { pageScript } from "./pageScript";
import { pageTimings, timingOwner } from "./pageTimings";
import { propertySave } from "./propertySave";
import { usePageReconnect } from "./usePageReconnect";
import {
  explanationOf,
  labelOf,
  HEADER_TEXT_SCALE,
  Mark,
  OthersHere,
  PageLoading,
  pageStyles as styles,
  Strip,
  type MarkKey,
} from "./pageParts";

type Param = string | string[] | undefined;
type PageParams = { path?: Param; workspace?: Param; heading?: Param; t0?: Param };
const one = (value: Param) => (typeof value === "string" ? value : undefined);
const inferPropertyField = (key: string, value: RecordValue): FieldDefinition => {
  if (typeof value === "boolean") return { name: key, type: "checkbox" };
  if (typeof value === "number") return { name: key, type: "number" };
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value))
    return { name: key, type: "date" };
  if (typeof value === "string" && /^https?:\/\//i.test(value)) return { name: key, type: "url" };
  return { name: key, type: "text" };
};

// A link names the workspace it was made in. The page never shows from another, which may hold the same path. With none
// open, it says why, unless the link also names a store instance, as a canvas card does.
export function ServerPage() {
  const { data } = useAccountStores();
  const signIn = useSignIn();
  const params = useLocalSearchParams<PageParams & { objectId?: string; instance?: string }>();
  const path = one(params.path) ?? "";
  const workspace = one(params.workspace);
  const heading = one(params.heading);
  const elsewhere = workspace !== undefined && data !== null && data.workspaceId !== workspace;
  const heldRef = useRef<HeldPageMount | null>(null);
  const holdingRef = useRef(false);
  const activeKey = useRef("");
  const latestInstance = useRef(0);
  const [, setSync] = useState(0);
  const instance = data?.instance ?? 0;
  const mount = elsewhere
    ? null
    : pageMountKey(
        heldRef.current,
        { signIn, workspaceId: data?.workspaceId ?? null, instance, path },
        holdingRef.current,
      );
  useLayoutEffect(() => {
    latestInstance.current = instance;
    if (!mount) {
      heldRef.current = null;
      holdingRef.current = false;
      activeKey.current = "";
      return;
    }
    if (mount.key !== activeKey.current) holdingRef.current = false;
    heldRef.current = mount.held;
    activeKey.current = mount.key;
    if (!holdingRef.current && mount.held && mount.held.instance !== instance)
      setSync((value) => value + 1);
  });
  const onHold = useCallback((forKey: string, next: boolean) => {
    if (forKey !== activeKey.current) return;
    holdingRef.current = next;
    if (!next && heldRef.current && heldRef.current.instance !== latestInstance.current)
      setSync((value) => value + 1);
  }, []);
  if (!mount || (params.instance !== undefined && params.instance !== String(mount.held?.instance)))
    return <ElsewherePage />;
  return (
    <PageScreen
      key={JSON.stringify([mount.key, params.objectId])}
      expectedObjectId={params.objectId}
      mountKey={mount.key}
      path={path}
      heading={heading}
      tap={Number(one(params.t0)) || undefined}
      onHold={onHold}
    />
  );
}

/** A page whose workspace is no longer the one open, as when another device hid it. */
function ElsewherePage() {
  const theme = useTheme();
  return (
    <View style={[styles.screen, { backgroundColor: theme.bg }]}>
      <Stack.Screen options={{ title: "", headerTitle: undefined, headerRight: undefined }} />
      <ScreenFailure text={documentWords.noLongerAvailable} />
    </View>
  );
}

const noSession = () => () => undefined;
const NO_STATE: PageLiveState = {
  phase: "ended",
  reason: null,
  facts: null,
  unsent: false,
  shown: false,
};
/** A failed open's cause, as the server's other failures say it; null for a lost connection. */
const openProblem = (reason: string): ServerProblemKind | null =>
  reason === "not-found"
    ? "refused"
    : reason === "offline" ||
        reason === "server-busy" ||
        reason === "refused" ||
        reason === "invalid"
      ? reason
      : null;

function PageScreen(props: {
  expectedObjectId?: string;
  mountKey: string;
  path: string;
  heading: string | undefined;
  tap?: number;
  onHold: (forKey: string, holding: boolean) => void;
}) {
  const { mountKey, path, heading, tap, onHold } = props;
  const theme = useTheme();
  const router = useRouter();
  const name = path.split("/").pop() ?? path;
  const view = useMemo(() => views.page(path), [path]);
  const { state: found, retry } = useView(view);
  // Keep the sheet's selection through the final editor report and the write.
  // A feed read can already describe a new file before the write answers.
  const [mutation, setMutation] = useState<
    { kind: "version" } | { kind: "file"; objectId: string; last: string | null } | null
  >(null);
  const mutatingRef = useRef<"file" | "version" | null>(null);
  const mutating = mutation !== null;
  // A file action can finish under another screen. Never bind this screen
  // to a replacement at the old path, including after Undo of a delete.
  const [finishedFile, setFinishedFile] = useState<{
    objectId: string;
    kind: "renamed" | "deleted" | "restored";
    last?: string;
  } | null>(null);
  const pendingFile = mutation?.kind === "file" ? mutation : null;
  const expectedObjectId =
    props.expectedObjectId ?? pendingFile?.objectId ?? finishedFile?.objectId;
  const current = withoutEarlierFile(found, expectedObjectId);
  // Delete invalidates the path before reporting success. A later server read
  // of the same object can confirm a restore from Deleted files or another device.
  useEffect(() => {
    if (
      finishedFile?.kind === "deleted" &&
      !current.loading &&
      !current.fromCache &&
      !current.stale &&
      !current.problem &&
      current.value?.kind === "page" &&
      current.value.objectId === finishedFile.objectId
    )
      setFinishedFile({ kind: "restored", objectId: finishedFile.objectId });
  }, [finishedFile, current]);
  // A path-keyed read may still contain a previous occupant, including its last text after deletion.
  const state: typeof current = pendingFile
    ? {
        ...current,
        value:
          pendingFile.last === null
            ? null
            : { kind: "page", objectId: pendingFile.objectId, markdown: pendingFile.last },
        problem: null,
        stale: false,
      }
    : finishedFile && finishedFile.kind !== "restored"
      ? {
          ...current,
          value: {
            kind: "missing",
            ...(finishedFile.last !== undefined ? { last: finishedFile.last } : {}),
          },
          problem: null,
        }
      : expectedObjectId !== undefined &&
          (current.value?.kind === "missing" ||
            (current.value?.kind === "page" && current.value.objectId !== expectedObjectId))
        ? { ...current, value: current.loading ? null : { kind: "missing" } }
        : current;
  const { state: docCollectionsState } = useView(views.documentCollections);
  const showToast = useShowToast();
  const { current: currentWorkspace } = useShownWorkspaces();
  const folder = parentFolder(path);
  const docCollection = folder
    ? (docCollectionsState.value?.find((c) => c.path === folder) ?? null)
    : null;
  const insideDocCollection = Boolean(
    folder &&
    docCollectionsState.value?.some((c) => folder === c.path || folder.startsWith(c.path + "/")),
  );
  const propertyFields = useMemo(() => docCollection?.fields ?? [], [docCollection]);
  const [relationLabels, setRelationLabels] = useState<Readonly<Record<string, string>>>({});
  // The records this page's relations link to, by ID, as the page reports them and the server finds them.
  const [relationIds, setRelationIds] = useState<readonly string[]>([]);
  const [linksAttempt, setLinksAttempt] = useState(0);
  // Its relations stay as text until the lookup works.
  const linksFailed = useLatest((prob: ServerProblemKind) =>
    showToast({
      tone: "failure",
      title: collectionWords.recordLinksFailed,
      body: problemText(prob),
      action: { label: noticesWords.tryAgain, onPress: () => setLinksAttempt((n) => n + 1) },
    }),
  );
  const [relationPaths, setRelationPaths] = useState<Readonly<Record<string, string>>>({});
  const [editingProp, setEditingProp] = useState<{
    /** The file the edit was opened on, which another may since have replaced at this path. */
    readonly objectId: string;
    readonly key: string;
    readonly field: FieldDefinition;
    readonly value: RecordValue;
  } | null>(null);
  const [propSaving, setPropSaving] = useState(false);
  const [propError, setPropError] = useState<string | null>(null);
  const pendingPropReq = useRef<string | null>(null);
  const fallbackPropReq = useRef<{
    readonly key: string;
    readonly valueJson: string;
    readonly id: string;
  } | null>(null);
  const mountedRef = useMounted();
  const problemText = useProblemText();
  const kept = useKeptContentProblem(state.problem, retry);
  const focused = useIsFocused();
  const { data, livePages, pageDrafts } = useAccountStores();
  const signIn = useSignIn();
  // The web view this mount took, and no other.
  const web = useRef<TakenEditor | null>(null);
  const [shown, setShown] = useState<{ mount: number; id: number } | null>(null);
  const [commentsOpen, setCommentsOpen] = useState(false);

  // A page deleted while open keeps the last text its workspace's store read of it.
  const deleted = state.value?.kind === "missing" && state.value.last !== undefined;
  const read =
    state.value?.kind === "page"
      ? state.value.markdown
      : state.value?.kind === "missing"
        ? (state.value.last ?? null)
        : null;

  // The web view's page, prepared synchronously when already on disk; Try again after a lost page prepares it again.
  const [uri, setUri] = useState<string | null>(() => cachedEditorHtmlUri());
  const [lostPage, setLostPage] = useState<false | "failed" | "noSpace" | "unsaved">(false);
  const [needsNewer, setNeedsNewer] = useState(false);
  const [unwritten, setUnwritten] = useState<{ mount: number; text: string } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [host] = useState(() =>
    createPageHost({ inject: (script) => web.current?.injectJavaScript(script) }),
  );
  const { mount, painted, live, stopped } = useSyncExternalStore(host.subscribe, host.state);
  const [timing] = useState(() => pageTimings?.open(name, timingOwner(signIn), tap));
  const [started, setStarted] = useState<number | null>(null);
  const given = useRef<{ mount: number; markdown: string; objectId: string | null } | null>(null);
  const sentTo = (to: number) => (given.current?.mount === to ? given.current.markdown : null);
  const sentObjectIdTo = (to: number) =>
    given.current?.mount === to ? given.current.objectId : null;
  useEffect(() => () => void host.gone(), [host]);
  // The account's teardown reaches the page from the start, before any session opens.
  const workspaceId = data?.workspaceId;
  useEffect(() => {
    if (workspaceId !== undefined) return livePages.add({ signIn, workspaceId }, host);
  }, [livePages, signIn, workspaceId, host]);
  // The page's images load from this workspace only, and reach only the web view that asked.
  const images = useRef<ReturnType<typeof createPageImages> | null>(null);
  useEffect(() => {
    if (!data) return;
    const pictures = createPictureCache(signIn, data);
    const loader = createPageImages({
      path,
      data,
      isCurrent: () => signIn.isCurrent(),
      read: (file) => pictures.picture(file).then((uri) => new File(uri).base64()),
      reply(to, message) {
        if (host.state().mount === to)
          web.current?.injectJavaScript(`window.__dohcImage?.(${JSON.stringify(message)}); true;`);
      },
    });
    images.current = loader;
    return () => {
      loader.close();
      pictures.close();
      if (images.current === loader) images.current = null;
    };
  }, [data, signIn, path, host]);
  useEffect(() => {
    let current = true;
    editorHtmlUri().then(
      (found) => {
        if (current) setUri((cur) => (cur === found ? cur : found));
      },
      (error: unknown) => {
        if (current) setLostPage(isOutOfSpace(error) ? "noSpace" : "failed");
      },
    );
    return () => {
      current = false;
    };
  }, [attempt]);

  const canOpenLive = data !== null;
  const editsLive = canOpenLive && state.value?.kind === "page" && !stopped && !mutating;
  const liveState = useSyncExternalStore(
    live?.subscribe ?? noSession,
    live?.state ?? (() => NO_STATE),
  );
  useEffect(() => {
    const update = () => onHold(mountKey, live !== null && holdsMount(live.state()));
    update();
    return live?.subscribe(update);
  }, [live, mountKey, onHold]);
  const holding =
    live !== null &&
    holdsPage(liveState) &&
    (liveState.shown || liveState.phase !== "lost" || holdsMount(liveState));
  const liveShown = liveState.facts?.status === "live";
  useEffect(() => {
    if (liveShown) timing?.("live");
  }, [liveShown, timing]);
  const liveNow = liveState.phase === "open" && liveShown;
  useEffect(() => {
    if (liveNow) return data?.holdLive(view);
  }, [liveNow, data, view]);
  const visible = useVisible();
  // From the question about unsent edits until the page closes or the person stays, no reconnect may send them. Another
  // page can still stop the way out: then coming back here ends it. After Discard only Try again does.
  const [deciding, setDeciding] = useState<"asked" | "discarded" | null>(null);
  useEffect(() => {
    if (focused) setDeciding((now) => (now === "discarded" ? now : null));
  }, [focused]);
  const { state: feedState } = useFeed();
  const reconnect = usePageReconnect(
    live,
    visible && deciding === null && !mutating,
    feedState.reach,
  );
  const connection = reconnect.state ?? liveState;
  const tryAgain = () => {
    if (mutatingRef.current) return;
    setDeciding(null);
    reconnect.tryAgain();
  };
  const others = usePagePeople(
    signIn,
    data,
    visible && !deleted && liveNow ? (liveState.objectId ?? null) : null,
  );
  const lifecycle = useFileLifecycle(currentWorkspace);
  const readObjectId = state.value?.kind === "page" ? (state.value.objectId ?? null) : null;
  const displayedReadObjectId = holding ? (sentObjectIdTo(mount) ?? readObjectId) : readObjectId;
  const objectId =
    live !== null && liveState.shown ? (liveState.objectId ?? null) : displayedReadObjectId;
  // A feed refresh can replace a file with identical Markdown without remounting the editor.
  const shownLive =
    connection.reason === "paused" && (deleted || connection.pausedObjectId !== objectId)
      ? { ...connection, reason: "document-unavailable" }
      : connection;
  const canEditFiles =
    canWriteFiles(data, currentWorkspace) &&
    isLifecycleManagedPath(path) &&
    !deleted &&
    objectId !== null &&
    !mutating;
  const canRenameFile = canEditFiles && !insideDocCollection;
  const canWriteProps = canWriteFiles(data, currentWorkspace) && !deleted && !mutating;
  const liveProps =
    canWriteProps && live !== null && liveState.shown && liveState.facts?.status === "live";
  const fallbackProps =
    canWriteProps &&
    objectId !== null &&
    liveState.phase === "refused" &&
    (liveState.reason === "live-document-without-lineage" ||
      liveState.reason === "live-seed-fidelity-refused");
  const propertiesEditable = liveProps || fallbackProps;
  useEffect(() => {
    if (!painted) return;
    web.current?.injectJavaScript(
      `window.__dohcSetPropertiesEditable?.(${JSON.stringify(propertiesEditable)}); true;`,
    );
  }, [painted, propertiesEditable]);
  useEffect(() => {
    if (!painted) return;
    web.current?.injectJavaScript(
      `window.__dohcSetPropertyContext?.(${JSON.stringify({ fields: propertyFields, relationLabels, linked: Object.keys(relationPaths) })}); true;`,
    );
  }, [painted, propertyFields, relationLabels, relationPaths]);
  useEffect(() => {
    if (!data || relationIds.length === 0) {
      setRelationPaths({});
      return;
    }
    const active = data;
    const abort = new AbortController();
    readDocumentRecordLinks(signIn.client, active.workspaceId, relationIds, abort.signal)
      .then((value) => {
        if (abort.signal.aborted || !signIn.isCurrent() || !active.isOpen()) return;
        const found = Object.entries(value);
        setRelationLabels((cur) => ({
          ...cur,
          ...Object.fromEntries(found.map(([id, link]) => [id, link.title])),
        }));
        // A link to this page itself opens nothing, so its row stays as it is.
        setRelationPaths(
          Object.fromEntries(
            found.flatMap(([id, link]) => (link.path === path ? [] : [[id, link.path]])),
          ),
        );
      })
      .catch((error: unknown) => {
        if (abort.signal.aborted || !signIn.isCurrent() || !active.isOpen()) return;
        const prob = shownProblem(error);
        if (prob) linksFailed.current(prob);
      });
    return () => abort.abort();
  }, [data, path, relationIds, signIn, linksAttempt, linksFailed]);
  useEffect(() => {
    if (!liveProps && pendingPropReq.current !== null) {
      pendingPropReq.current = null;
      setPropSaving(false);
      setPropError(collectionWords.editPropertyFailed);
    }
  }, [liveProps]);
  const saveProperty = async (
    nextValue: RecordValue,
    nextLabels?: Readonly<Record<string, string>>,
  ) => {
    if (!editingProp || propSaving) return;
    if (nextLabels && Object.keys(nextLabels).length > 0)
      setRelationLabels((cur) => ({ ...cur, ...nextLabels }));
    const save = propertySave(editingProp.objectId, {
      objectId,
      live: liveProps,
      fallback: fallbackProps,
    });
    if (save.to === "live") {
      const reqId = newFileRequestId();
      pendingPropReq.current = reqId;
      setPropSaving(true);
      setPropError(null);
      web.current?.injectJavaScript(
        `window.__dohcPatchFrontmatter?.(${JSON.stringify({ key: editingProp.key, value: nextValue, requestId: reqId })}); true;`,
      );
      return;
    }
    if (save.to === "nowhere" || !data) {
      setPropError(save.to === "nowhere" ? save.reason : collectionWords.editPropertyFailed);
      return;
    }
    const active = data;
    const valueJson = JSON.stringify(nextValue);
    if (
      fallbackPropReq.current?.key !== editingProp.key ||
      fallbackPropReq.current.valueJson !== valueJson
    )
      fallbackPropReq.current = { key: editingProp.key, valueJson, id: newFileRequestId() };
    setPropSaving(true);
    setPropError(null);
    try {
      const res = await documentCollectionWrites(
        signIn.client,
        active.workspaceId,
      ).editRecordFields({
        path,
        expectedObjectId: save.expectedObjectId,
        fields: { [editingProp.key]: nextValue },
        requestId: fallbackPropReq.current.id,
      });
      if (!mountedRef.current || !signIn.isCurrent() || !active.isOpen()) return;
      if (!res.ok) {
        setPropError(res.reason);
        return;
      }
      fallbackPropReq.current = null;
      setEditingProp(null);
      active.invalidate(views.page(path), true);
      active.invalidate(views.files);
    } catch (cause) {
      if (!mountedRef.current || !signIn.isCurrent() || !active.isOpen()) return;
      const prob = shownProblem(cause);
      setPropError(prob ? problemText(prob) : collectionWords.editPropertyFailed);
    } finally {
      if (mountedRef.current) setPropSaving(false);
    }
  };
  const cancelMutation = (owner: "file" | "version") => {
    if (mutatingRef.current !== owner) return;
    mutatingRef.current = null;
    setMutation(null);
  };
  const guardUnsent = () => {
    const state = host.state().live?.state() ?? NO_STATE;
    if (!holdsForMutation(state)) return false;
    if (state.confirming && !state.unsent) {
      Alert.alert(documentWords.checkingEdits);
      return true;
    }
    Alert.alert(
      documentWords.unsentTitle,
      documentWords.unsentBody,
      [{ text: confirmWords.cancel, style: "cancel" }],
      { cancelable: true },
    );
    return true;
  };
  const closeSocketBeforeMutation = async (change: NonNullable<typeof mutation>) => {
    const owner = change.kind;
    const session = host.state().live;
    // A failed rename can leave the same sheet open for a corrected name.
    if (mutatingRef.current)
      return owner === "file" && mutatingRef.current === owner && session === null;
    mutatingRef.current = owner;
    setMutation(change);
    if (session && (!(await session.stopEditing()) || host.state().live !== session)) {
      if (mountedRef.current) {
        cancelMutation(owner);
        guardUnsent();
      }
      return false;
    }
    await host.gone();
    return mountedRef.current && mutatingRef.current === owner;
  };
  // Restoring an earlier version, or undoing that, reaches this page from another screen or a toast.
  const versionHold = useLatest({
    guardUnsent,
    close: () => closeSocketBeforeMutation({ kind: "version" }),
    reopen: () => cancelMutation("version"),
  });
  useEffect(() => {
    if (workspaceId === undefined) return;
    return addOpenPage({
      workspaceId,
      path,
      guardUnsent: () => mutatingRef.current !== null || versionHold.current.guardUnsent(),
      close: () => versionHold.current.close(),
      reopen: () => {
        if (mountedRef.current) versionHold.current.reopen();
      },
    });
  }, [workspaceId, path, versionHold]);
  const canSeeVersions =
    canEditFiles &&
    path.toLowerCase().endsWith(".md") &&
    currentWorkspace?.pageVersionsAvailable === true;
  const openVersions = () => {
    if (data && objectId && canSeeVersions)
      router.push(fileRoute("page-versions", data.workspaceId, path, { objectId }));
  };
  const selectedText = (id: string) =>
    readObjectId === id ? read : sentObjectIdTo(mount) === id ? sentTo(mount) : null;
  const startRename = () => {
    if (!canEditFiles || !objectId || guardUnsent()) return;
    const last = selectedText(objectId);
    lifecycle.openRename({
      path,
      objectId,
      guard: guardUnsent,
      before: () => closeSocketBeforeMutation({ kind: "file", objectId, last }),
      onDone: (nextPath) =>
        expectedObjectId
          ? router.setParams({ path: encodeURIComponent(nextPath) })
          : data && router.replace(fileRoute("page", data.workspaceId, nextPath)),
      onDoneInBackground: () => {
        setFinishedFile({ objectId, kind: "renamed" });
        cancelMutation("file");
      },
      onCancel: () => cancelMutation("file"),
    });
  };
  const startDelete = () => {
    if (!canEditFiles || !objectId || guardUnsent()) return;
    const last = selectedText(objectId);
    lifecycle.confirmDelete({
      path,
      objectId,
      guard: guardUnsent,
      before: () => closeSocketBeforeMutation({ kind: "file", objectId, last }),
      onDone: () => (router.canGoBack() ? router.back() : router.replace("/")),
      onDoneInBackground: () => {
        setFinishedFile({ objectId, kind: "deleted", ...(last !== null ? { last } : {}) });
        cancelMutation("file");
      },
      onRestored: () => setFinishedFile({ objectId, kind: "restored" }),
      onCancel: () => cancelMutation("file"),
    });
  };

  // A page a live session holds keeps the text its editor mounted with. A later read the phone can't show (too large,
  // missing) never takes the editor away, with edits only its provider has.
  // A newly mounted editor must not pin the cached text while a restore
  // refreshes the page. A failed first connection has no live text to keep.
  const refreshingVersion = mutation?.kind === "version" && !live;
  const markdown = refreshingVersion ? null : holding ? (sentTo(mount) ?? read) : read;
  useEffect(() => {
    if (markdown !== null) timing?.("read");
  }, [markdown, timing]);
  const reopen = () => {
    setLostPage(false);
    setUri(null);
    setAttempt((value) => value + 1);
    void host.gone();
  };

  const markKey: MarkKey = deleted
    ? "deleted"
    : live
      ? liveMark(shownLive)
      : editsLive
        ? "opening"
        : "readOnlyPhone";
  const [explaining, setExplaining] = useState(false);
  useBackCloses(explaining, () => setExplaining(false));
  // A link or wikilink tapped in the page: a heading here, a web or mail link, or a file the workspace lists. Nothing
  // else opens.
  // Reads the cached file list on demand so workspace file churn doesn't re-render the page screen, and loads it once
  // when a workspace link is tapped before Home has fetched `views.files` (or while it is stale).
  const linkRequest = useRef(0);
  const focusedNow = useLatest(focused);
  const navigateLink = (
    link: NonNullable<ReturnType<typeof resolvePageLink>>,
    currentPath: string,
  ) => {
    if (link.kind === "heading")
      web.current?.injectJavaScript(
        `window.__dohcScrollToHeading?.(${JSON.stringify(link.heading)}); true;`,
      );
    else if (link.kind === "external" || link.kind === "mailto") openWebLink(link.url);
    else if (link.kind === "page") {
      if (link.path === currentPath) {
        if (link.heading)
          web.current?.injectJavaScript(
            `window.__dohcScrollToHeading?.(${JSON.stringify(link.heading)}); true;`,
          );
        return;
      }
      if (data)
        router.push(fileRoute("page", data.workspaceId, link.path, { heading: link.heading }));
    } else if (data) router.push(fileRoute(link.kind, data.workspaceId, link.path));
  };
  const openLink = (href: string, linkKind: LinkKind) => {
    const token = (linkRequest.current += 1);
    const filesState = data?.state(views.files);
    const immediate = resolvePageLink(href, path, filesState?.value ?? null, linkKind);
    if (immediate) {
      navigateLink(immediate, path);
      return;
    }
    if (!data || !filesState || (filesState.value !== null && !filesState.stale)) return;
    void data
      .refresh(views.files)
      .then(() => {
        if (
          !mountedRef.current ||
          !focusedNow.current ||
          linkRequest.current !== token ||
          !data.isOpen()
        )
          return;
        const loaded = resolvePageLink(href, path, data.state(views.files).value ?? null, linkKind);
        if (loaded) navigateLink(loaded, path);
      })
      .catch(() => {});
  };
  const editProperty = (key: string, val: RecordValue) => {
    if (objectId === null) return;
    const defined = propertyFields.find((f) => f.name === key);
    if (
      defined
        ? Array.isArray(val) &&
          defined.type !== "multi-select" &&
          !(defined.type === "relation" && defined.many)
        : val !== null && typeof val === "object"
    )
      return;
    const field = defined ?? inferPropertyField(key, val);
    fallbackPropReq.current = null;
    setPropError(null);
    setPropSaving(false);
    setEditingProp({ objectId, key, field, value: val });
  };
  // A relation's row opens the record it links to, or offers each record and Edit; any other row edits.
  const tapProperty = (key: string, val: RecordValue, editable: boolean) => {
    const relation = propertyFields.find((f) => f.name === key)?.type === "relation";
    const ids = new Set(relation ? (Array.isArray(val) ? val : [val]) : []);
    const links = [...ids].flatMap((id) =>
      typeof id === "string" && Object.hasOwn(relationPaths, id)
        ? [{ path: relationPaths[id]!, title: relationLabels[id] ?? id }]
        : [],
    );
    const open = (linkPath: string) =>
      data && router.push(fileRoute("page", data.workspaceId, linkPath));
    if (links.length === 0) {
      if (editable) editProperty(key, val);
      return;
    }
    const [only] = links;
    if (only && links.length === 1 && !editable) {
      open(only.path);
      return;
    }
    void choose({
      title: key,
      options: [
        ...links.map((link) => ({ label: collectionWords.openRecord(link.title) })),
        ...(editable ? [{ label: collectionWords.edit }] : []),
      ],
    }).then((picked) => {
      if (picked === null || !mountedRef.current) return;
      const link = links[picked];
      if (link) open(link.path);
      else editProperty(key, val);
    });
  };
  const handleMessage = (raw: string, from: number) => {
    const hostState = host.state();
    // An earlier web view's message, on its way when this one replaced it.
    if (from !== hostState.mount) return;
    let data: unknown;
    try {
      data = JSON.parse(raw);
    } catch {
      return;
    }
    if (typeof data !== "object" || data === null || !("kind" in data)) return;
    if (data.kind === "live") hostState.live?.receive(data);
    if (data.kind === "keep") keptEdits.current?.receive(data);
    if (data.kind === "started") setStarted(from);
    if (data.kind === "painted") {
      host.painted(from);
      web.current?.painted();
    }
    if (data.kind === "started" || data.kind === "painted") timing?.(data.kind);
    // The page's fonts didn't load, so it didn't draw: Try again mounts a fresh page.
    if (data.kind === "fontsFailed") setLostPage("failed");
    if (data.kind === "unsupportedFormat") setNeedsNewer(true);
    if (data.kind === "unwritten")
      setUnwritten({
        mount: from,
        text:
          "why" in data && data.why === "overtaken"
            ? documentWords.unwrittenOvertaken
            : documentWords.unwritten,
      });
    if (data.kind === "propertyTap" && "key" in data && typeof data.key === "string")
      tapProperty(
        data.key,
        ("value" in data ? data.value : null) as RecordValue,
        "editable" in data && data.editable === true && propertiesEditable,
      );
    if (
      data.kind === "relationIds" &&
      "ids" in data &&
      Array.isArray(data.ids) &&
      data.ids.every((id) => typeof id === "string")
    ) {
      const ids = data.ids as string[];
      setRelationIds((cur) => (cur.join("\n") === ids.join("\n") ? cur : ids));
    }
    if (
      (data.kind === "propertySaved" || data.kind === "propertyError") &&
      "requestId" in data &&
      data.requestId === pendingPropReq.current
    ) {
      pendingPropReq.current = null;
      setPropSaving(false);
      if (data.kind === "propertySaved") setEditingProp(null);
      else
        setPropError(
          "reason" in data && data.reason === "refused"
            ? collectionWords.propertyRefused
            : collectionWords.editPropertyFailed,
        );
    }
    if (data.kind === "link" && "href" in data && typeof data.href === "string")
      openLink(data.href, "wikilink" in data && data.wikilink === true ? "wikilink" : "markdown");
    if (
      data.kind === "image" &&
      "token" in data &&
      typeof data.token === "string" &&
      "src" in data &&
      typeof data.src === "string"
    )
      images.current?.ask(from, data.token, data.src);
    // The answer to the one Copy or Export waiting for it; the page can't send its Markdown unasked.
    if (data.kind === "markdown" || data.kind === "markdownUnavailable") {
      const wants = wantsMarkdown.current;
      wantsMarkdown.current = null;
      const text =
        "markdown" in data && typeof data.markdown === "string" ? data.markdown : markdown;
      if (text !== null) wants?.run(text);
      else wants?.failed?.();
    }
  };
  useEffect(() => {
    const sent = sentTo(mount);
    if (started !== mount || markdown === null || sent === markdown) return;
    if (sent !== null && live) {
      void host.gone();
      return;
    }
    if (sent !== null && !painted) return;
    given.current = { mount, markdown, objectId: displayedReadObjectId };
    web.current?.injectJavaScript(
      sent === null
        ? pageScript({
            title: pageTitle(path),
            markdown,
            live: canOpenLive,
            propertyFields,
            propertiesEditable,
            relationLabels,
            heading,
          })
        : `window.__dohcReplaceRead?.(${JSON.stringify(markdown)}); true;`,
    );
  }, [started, mount, markdown, painted, live, path, host]);

  // Copy and Export take the live document once the page shows it, edits included; otherwise the text as it was read.
  // `failed` runs when no text will come: another copy or export took its place, or the web view is gone.
  const wantsMarkdown = useRef<{ run(text: string): void; failed?(): void } | null>(null);
  const withMarkdown = (run: (text: string) => void, failed?: () => void) => {
    if (web.current && live && liveState.phase !== "ended" && liveState.shown) {
      wantsMarkdown.current?.failed?.();
      wantsMarkdown.current = { run, failed };
      web.current.injectJavaScript(
        `(window.__dohcCopyMarkdown ?? (() => window.ReactNativeWebView?.postMessage('{"kind":"markdownUnavailable"}')))(); true;`,
      );
    } else if (markdown !== null) run(markdown);
    else failed?.();
  };
  useEffect(
    () => () => {
      wantsMarkdown.current?.failed?.();
      wantsMarkdown.current = null;
    },
    [mount],
  );
  const [copied, markCopied] = useCopiedMark();
  const copyMarkdown = (then?: () => void, failed?: () => void) =>
    withMarkdown((text) => {
      copyText(text);
      markCopied();
      then?.();
    }, failed);
  const exportCleanup = useRef<(() => void) | null>(null);
  useEffect(
    () => () => {
      exportCleanup.current?.();
      exportCleanup.current = null;
    },
    [],
  );
  const exportMarkdown = () =>
    withMarkdown((text) => {
      void exportMarkdownFile(name, text).then((result) => {
        if (!mountedRef.current) {
          result.remove();
          return;
        }
        if (result.ok) {
          exportCleanup.current?.();
          exportCleanup.current = result.remove;
        } else {
          showToast({ tone: "failure", title: workspaceWords.fileOpenFailed });
        }
      });
    });
  // Leaving with edits the server hasn't applied asks first. The way out runs once the next render has let the page go.
  const [leaving, setLeaving] = useState<(() => void) | null>(null);
  const question = useRef(0);
  usePreventRemove(
    (holdsForMutation(liveState) || (mutating && live !== null)) && !leaving,
    ({ repeat }) => {
      // Don't remove the bridge while a file change waits for its final draft.
      // After a timeout the person can still explicitly copy or discard it.
      const latest = host.state().live?.state() ?? NO_STATE;
      if (mutatingRef.current) {
        Alert.alert(documentWords.checkingEdits);
        return;
      }
      const leave = () => setLeaving(() => repeat);
      // This question replaces an earlier one: that one's answer no longer counts, nor does a copy of it that never came.
      const mine = ++question.current;
      const stay = () => {
        if (question.current === mine) setDeciding(null);
      };
      if (wantsMarkdown.current?.failed) wantsMarkdown.current = null;
      setDeciding("asked");
      Alert.alert(
        latest.unsent ? documentWords.unsentTitle : documentWords.unconfirmedEdits,
        documentWords.unsentBody,
        [
          { text: confirmWords.cancel, style: "cancel", onPress: stay },
          { text: documentWords.copyAsMarkdown, onPress: () => copyMarkdown(leave, stay) },
          {
            text: documentWords.discardEdits,
            style: "destructive",
            onPress() {
              setDeciding("discarded");
              keptEdits.current?.discard();
              leave();
            },
          },
        ],
        { cancelable: true, onDismiss: stay },
      );
    },
  );
  useEffect(() => leaving?.(), [leaving]);

  // Edits an earlier editor left unconfirmed (keptPage.ts) go back into the page. Ones that can't are asked about, one
  // at a time: only Discard deletes them.
  const asked = useRef<Promise<unknown>>(Promise.resolve());
  const askedOf = useRef(new Set<string>());
  const askDiscard = useCallback((page: KeptPage) => {
    if (askedOf.current.has(page.id)) return Promise.resolve(false);
    askedOf.current.add(page.id);
    const answer = asked.current.then(
      () =>
        new Promise<boolean>((resolve) => {
          if (!mountedRef.current) return resolve(false);
          Alert.alert(
            documentWords.unsentTitle,
            documentWords.unsentBody,
            [
              { text: confirmWords.cancel, style: "cancel", onPress: () => resolve(false) },
              ...(page.draft.markdown
                ? [
                    {
                      text: documentWords.copyAsMarkdown,
                      onPress() {
                        copyText(page.draft.markdown);
                        resolve(false);
                      },
                    },
                  ]
                : []),
              {
                text: documentWords.discardEdits,
                style: "destructive",
                onPress: () => resolve(true),
              },
            ],
            { cancelable: true, onDismiss: () => resolve(false) },
          );
        }),
    );
    asked.current = answer;
    return answer;
  }, []);
  const keptEdits = useRef<KeptPageEdits | null>(null);
  useEffect(() => {
    if (!live || workspaceId === undefined) return;
    let own: KeptPageEdits | null = null;
    // Its file is known once the page is live, before it takes an edit.
    const start = () => {
      const { objectId } = live.state();
      if (own || !objectId) return;
      keptEdits.current = own = createKeptPage({
        drafts: pageDrafts,
        signIn,
        workspaceId,
        objectId,
        path,
        offer: (edits) =>
          web.current?.injectJavaScript(`window.__dohcRestore?.(${JSON.stringify(edits)}); true;`),
        ask: askDiscard,
      });
    };
    start();
    const unsubscribe = live.subscribe(start);
    return () => {
      unsubscribe();
      own?.end();
      if (keptEdits.current === own) keptEdits.current = null;
    };
  }, [live, pageDrafts, signIn, workspaceId, path, askDiscard]);
  // Even on a paused page, offer to copy earlier drafts while the owner has editing stopped.
  const stuck =
    needsNewer ||
    state.value?.kind === "missing" ||
    state.value?.kind === "too-large" ||
    (liveState.phase === "refused" &&
      liveState.reason !== "capacity-refused" &&
      liveState.reason !== "live_host_full");
  const stuckObjectId = expectedObjectId ?? readObjectId;
  useEffect(() => {
    if (!stuck || liveState.shown || !focused || workspaceId === undefined) return;
    let current = true;
    pageDrafts.stranded(signIn, workspaceId, { objectId: stuckObjectId, path }).then(
      async (pages) => {
        for (const page of pages) {
          if (!current) return;
          if (await askDiscard(page)) pageDrafts.drop(signIn, workspaceId, page.id);
        }
      },
      // Ones that can't be read stay kept for the next opening.
      () => undefined,
    );
    return () => {
      current = false;
    };
  }, [
    stuck,
    live,
    liveState.shown,
    focused,
    workspaceId,
    pageDrafts,
    signIn,
    stuckObjectId,
    path,
    askDiscard,
  ]);

  // "Done" is the system's word for closing the keyboard (a platform difference): it shows only while typing. The page
  // hears how much the keyboard covers and keeps the caret above it. Child modal sheets keep their own keyboard state.
  const modalOpen = commentsOpen || editingProp !== null;
  const rawTyping = useKeyboardState((keyboard) => keyboard.isVisible);
  const rawKeyboardHeight = useKeyboardState((keyboard) =>
    keyboard.isVisible ? keyboard.height : 0,
  );
  const typing = focused && !modalOpen && rawTyping;
  const keyboardHeight = focused && !modalOpen ? rawKeyboardHeight : 0;
  useEffect(() => {
    if (!painted) return;
    web.current?.injectJavaScript(`window.__dohcKeyboard?.(${keyboardHeight}); true;`);
  }, [keyboardHeight, painted]);
  const endEditing = () => {
    web.current?.injectJavaScript("window.__dohcEndEditing?.(); true;");
    if (Platform.OS === "android") void KeyboardController.dismiss();
  };

  // No workspace open, as when another device hid the last one: the page says why, as Home and Chats do.
  const gap = useWorkspaceGap();
  const failure = gap ? (
    <NoWorkspace />
  ) : needsNewer ? (
    <ScreenFailure text={documentWords.needsNewerDohc} />
  ) : state.value?.kind === "missing" && !deleted && !holding ? (
    <ScreenFailure text={documentWords.noLongerAvailable} />
  ) : state.value?.kind === "too-large" && !holding ? (
    <ScreenFailure text={documentWords.tooLargeToOpen} />
  ) : !refreshingVersion && markdown === null && state.problem ? (
    <ScreenFailure
      text={documentWords.couldntRead}
      cause={problemText(state.problem)}
      onRetry={retry}
    />
  ) : lostPage ? (
    <ScreenFailure
      text={documentWords.couldntOpen}
      cause={
        lostPage === "noSpace"
          ? documentWords.notEnoughStorage
          : lostPage === "unsaved"
            ? documentWords.editsMayBeLost
            : undefined
      }
      onRetry={reopen}
    />
  ) : null;
  // A session whose web view is gone has no provider left: it ends, and the next web view to draw opens the page again.
  const webShown = failure === null && uri !== null;
  const heard = useLatest({
    message: handleMessage,
    lost(from: number) {
      if (from !== host.state().mount) return;
      // The spare can die while the app is in the background, and say so only once a page has it: the page takes a new
      // one instead, once.
      if (web.current?.spare && !host.state().painted) void host.gone();
      else setLostPage(holdsUnsent(host.state().live?.state() ?? NO_STATE) ? "unsaved" : "failed");
    },
  });
  // Each mount takes its own web view and gives it up when it ends: a loaded spare can have the page at once.
  useLayoutEffect(() => {
    if (!webShown || uri === null) return;
    const taken = editorPool.take(uri, {
      message: (raw) => heard.current.message(raw, mount),
      lost: () => heard.current.lost(mount),
    });
    web.current = taken;
    setShown({ mount, id: taken.id });
    if (taken.started) {
      setStarted(mount);
      timing?.("started");
    }
    return () => {
      if (web.current === taken) web.current = null;
      taken.release();
    };
  }, [webShown, uri, mount, heard, timing]);
  useEffect(() => {
    if (!webShown) void host.gone();
  }, [webShown]);
  useEffect(() => {
    if (markdown === null && !holding && sentTo(mount) !== null) void host.gone();
  }, [markdown, holding, mount]);
  // The session opens while the web view loads; its messages wait in the host until the page has drawn.
  useEffect(() => {
    if (!editsLive || !webShown || !data || mutatingRef.current) return;
    host.open((post) =>
      createPageLive({
        client: signIn.client,
        workspaceId: data.workspaceId,
        accountId: signIn.userId,
        path,
        post,
        expectedObjectId,
        readObjectId: displayedReadObjectId,
      }),
    );
  }, [editsLive, webShown, live, data, signIn, path, expectedObjectId, displayedReadObjectId]);

  const canShareLink = data !== null && !deleted;
  const shareLink = () => {
    if (!data || !canShareLink) return;
    void offerFileShareLink({
      signIn,
      workspaceId: data.workspaceId,
      path,
      subjectName: name,
      ...(objectId ? { expectedObjectId: objectId } : {}),
      isLive: () => mountedRef.current && data.isOpen(),
      showToast,
    });
  };

  // What stopped editing, under the header, with Try again when another open may work.
  const lostReason = shownLive.phase === "lost" ? shownLive.reason : null;
  const staleRead =
    !liveState.shown && !deleted && markdown !== null && (state.stale || markdown !== read);
  const liveStrip =
    shownLive.phase === "refused" ? (
      <Strip
        theme={theme}
        icon="lock"
        text={explanationOf(markKey)}
        {...(canRetryRefusal(shownLive)
          ? { action: documentWords.tryAgain, onAction: tryAgain }
          : {})}
      />
    ) : lostReason !== null ? (
      <Strip
        theme={theme}
        icon="lock"
        text={((problem) => (problem ? problemText(problem) : explanationOf(markKey)))(
          openProblem(lostReason),
        )}
        action={documentWords.tryAgain}
        onAction={tryAgain}
      />
    ) : null;

  // The header rebuilds only when what it shows changes, not on every keystroke's or sheet's render. Its buttons call
  // the latest actions when pressed.
  const headerActions = useLatest({
    endEditing,
    shareLink,
    copyMarkdown,
    exportMarkdown,
    openVersions,
    startRename,
    startDelete,
    canShareLink,
    canSeeVersions,
    canRenameFile,
    canEditFiles,
  });
  const showsText = markdown !== null;
  const headerOptions = useMemo(
    () => ({
      title: name,
      headerLargeTitle: false,
      headerTransparent: false,
      headerStyle: { backgroundColor: theme.bg },
      headerShadowVisible: false,
      headerTitle: () =>
        showsText ? (
          <Pressable
            onPress={() => setExplaining((value) => !value)}
            android_ripple={ripple(theme)}
            style={({ pressed }) => [styles.headerTitle, styles.titleTarget, pressOpacity(pressed)]}
            accessibilityRole="button"
            accessibilityLabel={[
              name,
              labelOf(markKey),
              ...(others ? [documentWords.othersHere(others.names, others.more)] : []),
            ].join(", ")}
            accessibilityValue={{
              text: [
                // One or two are already named in the label.
                ...(others && others.names.length + others.more > 2
                  ? [documentWords.allOthersHere(others.names, others.more)]
                  : []),
                explanationOf(markKey),
              ].join(" "),
            }}
          >
            <Text
              style={[styles.name, { color: theme.ink }]}
              numberOfLines={1}
              // Two lines have to fit the bar. The explanation has the same words at full size.
              maxFontSizeMultiplier={others ? HEADER_TEXT_SCALE : undefined}
            >
              {name}
            </Text>
            {others ? (
              <OthersHere people={others} theme={theme} />
            ) : (
              <Mark markKey={markKey} theme={theme} />
            )}
          </Pressable>
        ) : (
          <Text
            style={[styles.name, { color: theme.ink }]}
            numberOfLines={1}
            accessibilityRole="header"
          >
            {name}
          </Text>
        ),
      headerRight:
        Platform.OS === "android" && showsText
          ? () =>
              typing ? (
                <HeaderButton label="Done" onPress={() => headerActions.current.endEditing()} />
              ) : (
                <View style={{ flexDirection: "row", alignItems: "center" }}>
                  {!deleted ? (
                    <HeaderButton
                      icon={MessageSquare}
                      label={documentWords.comments}
                      onPress={() => setCommentsOpen(true)}
                    />
                  ) : null}
                  <HeaderButton
                    icon={copied ? Check : EllipsisVertical}
                    label={documentWords.documentActions}
                    onPress={() => {
                      const actions = headerActions.current;
                      void documentActions({
                        ...(actions.canShareLink ? { shareLink: actions.shareLink } : {}),
                        copyMarkdown: () => actions.copyMarkdown(),
                        exportMarkdown: () => actions.exportMarkdown(),
                        ...(actions.canSeeVersions ? { versions: actions.openVersions } : {}),
                        ...(actions.canRenameFile ? { rename: actions.startRename } : {}),
                        ...(actions.canEditFiles ? { remove: actions.startDelete } : {}),
                      });
                    }}
                  />
                </View>
              )
          : undefined,
    }),
    [name, theme, showsText, markKey, others, typing, deleted, copied, headerActions],
  );
  const headerToolbar = useMemo(
    () =>
      Platform.OS !== "ios" || !showsText ? null : (
        <Stack.Toolbar placement="right">
          {typing ? (
            <Stack.Toolbar.Button variant="done" onPress={() => headerActions.current.endEditing()}>
              Done
            </Stack.Toolbar.Button>
          ) : null}
          {!deleted ? (
            <Stack.Toolbar.Button
              hidden={typing}
              icon="text.bubble"
              accessibilityLabel={documentWords.comments}
              onPress={() => setCommentsOpen(true)}
            />
          ) : null}
          <Stack.Toolbar.Menu
            hidden={typing}
            icon={copied ? "checkmark" : "ellipsis"}
            accessibilityLabel={documentWords.documentActions}
          >
            {canShareLink ? (
              <Stack.Toolbar.MenuAction
                icon="link"
                onPress={() => headerActions.current.shareLink()}
              >
                {sharingWords.shareLink}
              </Stack.Toolbar.MenuAction>
            ) : null}
            <Stack.Toolbar.MenuAction
              icon="doc.on.doc"
              onPress={() => headerActions.current.copyMarkdown()}
            >
              {documentWords.copyAsMarkdown}
            </Stack.Toolbar.MenuAction>
            <Stack.Toolbar.MenuAction
              icon="square.and.arrow.up"
              onPress={() => headerActions.current.exportMarkdown()}
            >
              {documentWords.exportMarkdown}
            </Stack.Toolbar.MenuAction>
            {canSeeVersions ? (
              <Stack.Toolbar.MenuAction
                icon="clock.arrow.circlepath"
                onPress={() => headerActions.current.openVersions()}
              >
                {appWords.earlierVersions}
              </Stack.Toolbar.MenuAction>
            ) : null}
            {canRenameFile ? (
              <Stack.Toolbar.MenuAction
                icon="pencil"
                onPress={() => headerActions.current.startRename()}
              >
                {documentWords.rename}
              </Stack.Toolbar.MenuAction>
            ) : null}
            {canEditFiles ? (
              <Stack.Toolbar.MenuAction
                icon="trash"
                destructive
                onPress={() => headerActions.current.startDelete()}
              >
                {confirmWords.delete}
              </Stack.Toolbar.MenuAction>
            ) : null}
          </Stack.Toolbar.Menu>
        </Stack.Toolbar>
      ),
    [
      showsText,
      typing,
      deleted,
      copied,
      canShareLink,
      canSeeVersions,
      canRenameFile,
      canEditFiles,
      headerActions,
    ],
  );

  return (
    <View style={[styles.screen, { backgroundColor: theme.bg }]}>
      <Stack.Screen options={headerOptions} />
      {headerToolbar}
      {failure ?? (
        <>
          {/* What's shown stays while a refresh that failed, or a failing feed, waits for Try again. */}
          {staleRead ? (
            <Strip
              theme={theme}
              icon={state.loading ? "lock" : "failed"}
              text={state.loading ? documentWords.checkingPage : documentWords.stalePage}
              {...(!state.loading && {
                action: documentWords.tryAgain,
                onAction: () => {
                  retry();
                  if (lostReason !== null) tryAgain();
                },
              })}
            />
          ) : kept && markdown !== null && !liveState.shown ? (
            <Strip
              theme={theme}
              icon="failed"
              text={kept.text}
              action={documentWords.tryAgain}
              onAction={kept.retry}
            />
          ) : null}
          {staleRead && lostReason !== null ? null : liveStrip}
          {unwritten?.mount === mount ? (
            <Strip
              theme={theme}
              icon="failed"
              text={unwritten.text}
              action={documentWords.dismiss}
              onAction={() => setUnwritten(null)}
            />
          ) : null}
          {webShown && shown?.mount === mount ? (
            <PageScrollTop key={mount} active={focused} ready={painted} style={styles.web}>
              <PortalHost name={editorHost(shown.id)} style={styles.web} />
            </PageScrollTop>
          ) : null}
          {painted ? null : <PageLoading theme={theme} />}
        </>
      )}
      {explaining ? (
        <>
          {/* Behind the words, not around them, so a drag that scrolls them never closes them. */}
          <Pressable
            style={StyleSheet.absoluteFill}
            onPress={() => setExplaining(false)}
            accessibilityElementsHidden
          />
          <View
            accessibilityElementsHidden
            style={[
              styles.popover,
              { top: 4, backgroundColor: theme.raised, borderColor: theme.raisedLine },
            ]}
          >
            <ScrollView style={styles.popoverScroll} contentContainerStyle={styles.popoverContent}>
              {others ? (
                <Text style={[styles.popoverText, { color: theme.ink }]}>
                  {documentWords.allOthersHere(others.names, others.more)}
                </Text>
              ) : null}
              <Text style={[styles.popoverText, { color: theme.ink }]}>
                {explanationOf(markKey)}
              </Text>
            </ScrollView>
          </View>
        </>
      ) : null}
      {lifecycle.sheet}
      <FileCommentsSheet
        open={commentsOpen}
        path={path}
        objectId={objectId}
        onClose={() => setCommentsOpen(false)}
      />
      <PropertyEditorSheet
        field={editingProp?.field ?? null}
        value={editingProp?.value ?? null}
        saving={propSaving}
        allowDismissWhileSaving={liveProps}
        error={propError}
        relationLabels={relationLabels}
        onClose={() => {
          if (!propSaving || liveProps) {
            pendingPropReq.current = null;
            setPropSaving(false);
            setEditingProp(null);
            setPropError(null);
          }
        }}
        onSave={(val, labels) => void saveProperty(val, labels)}
      />
    </View>
  );
}
