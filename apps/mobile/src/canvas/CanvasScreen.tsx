import { accountWords } from "@dohc/interface-words/account";
import { documentWords } from "@dohc/interface-words/documents";
import { agentStateWords, chatWords, noticesWords } from "@dohc/interface-words/notices";
import { sharingWords } from "@dohc/interface-words/sharing";
import { canvasWords as words, workspaceWords } from "@dohc/interface-words/workspace";
import { canvasFolder, inkPath } from "@dohc/workspace-contracts/canvas";
import { INBOX_SCHEMA_PATH } from "@dohc/workspace-contracts/inbox";
import { useIsFocused, useRouter } from "expo-router";
import { SymbolView } from "expo-symbols";
import {
  lazy,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  type ScrollViewInstance,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from "react-native";
import { useReducedMotion } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Svg, { Circle, Defs, Pattern, Rect } from "react-native-svg";
import { useAccount, useAccountStores, useSignIn } from "../account/AccountProvider";
import { workspaceName } from "../chats/workspaceName";
import { choose } from "../confirm";
import { useShowing, useVisible } from "../conversation/useVisible";
import { DohcMark } from "../DohcMark";
import { haptics } from "../haptics";
import { SheetModal } from "../home/FileNameSheet";
import { LandsOnCapture, useCaptureLanding } from "../home/captureLanding";
import { useQuickCaptureSheet } from "../home/QuickCaptureSheet";
import type { CaptureHome } from "../home/unsentCapture";
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  Inbox,
  Layers,
  Menu as MenuIcon,
  Move,
  Plus,
  SquarePen,
} from "../icons";
import { ActionPill } from "../notices/ActionPill";
import { useNoticesUnread } from "../notices/NoticesState";
import { OfflineBand } from "../notices/OfflineBand";
import { SetToastDock } from "../notices/Toast";
import { Strip } from "../pages/pageParts";
import { sampleBuild } from "../sampleBuild";
import { canWriteFiles } from "../server/fileWrites";
import { serverName } from "../server/origin";
import { views } from "../server/workspaceData";
import { markLaunch } from "../startup";
import { useTheme } from "../theme";
import { pressOpacity, ripple, TOUCH } from "../touch";
import { useLatest } from "../useLatest";
import { HoldScreen, NoWorkspace } from "../workspace/ListStates";
import { useServerUnreachable } from "../workspace/serverUnreachable";
import { useFailureReport, useKeptContentProblem } from "../workspace/useView";
import { useCanvasSession } from "./CanvasSession";
import { shownCards, type DrawnCanvas } from "./connected/model";
import { canvasRows, gap, selectedCanvas } from "./overview";
import { Sight } from "../agents/Sight";
import { RoomWidget } from "./room/RoomWidget";
import { onScreen, roomJump, STAGE_PAD, type Extent, type WaitingRoom } from "./viewport";
import { useCanvasSources } from "./sources/useCanvasSources";
import { useChatsUnread } from "./useChatsUnread";
import { AddWidget } from "./AddWidget";
import { placedKeys } from "./arrangement";
import { targetOf, matches, type ReadyCanvas, type Target } from "./connected/widget";
import { useAddWidget } from "./useAddWidget";
import { useConfirmedTaps } from "./useConfirmedTaps";
import { useNewCanvas } from "./useNewCanvas";
import { Widget } from "./Widget";
import { Settles } from "../Landed";
import { SpringPressable } from "../SpringPressable";

const Arrange = lazy(() => import("./Arrange"));

/** How long after the canvas last moved to check which changed widgets it shows. */
const LOOK_MS = 100;
/** How long a screen or sheet takes to slide off the canvas. A card that settled under it would settle unseen. */
const UNCOVER_MS = 500;

function Paper() {
  const theme = useTheme();
  return (
    <View
      pointerEvents="none"
      style={StyleSheet.absoluteFill}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      <Svg width="100%" height="100%">
        <Defs>
          <Pattern id="paper" patternUnits="userSpaceOnUse" width={19} height={19}>
            <Circle cx={9} cy={9} r={0.85} fill={theme.subtle} opacity={0.32} />
          </Pattern>
        </Defs>
        <Rect width="100%" height="100%" fill="url(#paper)" />
      </Svg>
    </View>
  );
}

function Menu({ onOpen, onClose }: { onOpen(): void; onClose(): void }) {
  const theme = useTheme();
  const router = useRouter();
  const { data } = useAccountStores();
  const signIn = useSignIn();
  const chats = useChatsUnread();
  const notices = useNoticesUnread();
  const showing = useShowing(useVisible());
  const open = async () => {
    onOpen();
    const stillHere = showing();
    const items = [
      { label: words.unread(words.chats, chats), href: "/chats" },
      { label: words.unread(noticesWords.heading, notices), href: "/notices" },
      ...(sampleBuild
        ? []
        : [
            { label: workspaceWords.allWork, href: "/home" } as const,
            { label: sharingWords.receivedCanvases, href: "/received" } as const,
            ...(data ? [{ label: workspaceWords.search, href: "/search" } as const] : []),
            { label: chatWords.messagesOnPhone, href: "/outbox" } as const,
            { label: accountWords.settings, href: "/settings" } as const,
          ]),
    ] as const;
    const index = await choose({ options: items });
    onClose();
    const route = index === null ? null : items[index];
    if (route && stillHere() && signIn.isCurrent()) router.push(route.href);
  };
  return (
    <SpringPressable
      accessibilityRole="button"
      testID="canvas-menu"
      accessibilityLabel={words.menu}
      accessibilityValue={chats + notices ? { text: String(chats + notices) } : undefined}
      android_ripple={ripple(theme)}
      onPress={() => void open()}
      style={({ pressed }) => [
        styles.float,
        styles.circle,
        { backgroundColor: theme.raised, borderColor: theme.line },
        pressOpacity(pressed),
      ]}
    >
      <SymbolView
        name="line.3.horizontal"
        size={23}
        tintColor={theme.ink}
        fallback={<MenuIcon size={24} color={theme.ink} />}
      />
      {chats + notices > 0 ? (
        <View style={[styles.unread, { backgroundColor: theme.danger }]} />
      ) : null}
    </SpringPressable>
  );
}

function nameOf(entry: DrawnCanvas, index: number) {
  if ("title" in entry) return entry.title;
  return entry.status === "ready"
    ? entry.layout.title
    : entry.status === "loading"
      ? words.loading
      : words.missingAt(index + 1);
}

export function CanvasScreen() {
  const { data } = useAccount();
  useEffect(() => markLaunch("canvas"), []);
  return <Overview key={data?.instance ?? "no-home"} />;
}

function Overview() {
  const theme = useTheme();
  const router = useRouter();
  const { home, openRoom } = useCanvasSession();
  const { data, currentWorkspaceId, workspaces, choosingWorkspace, reloadWorkspaces } =
    useAccount();
  // Nothing to open yet: the empty screen reads the account's list again.
  const waitingForHome =
    !sampleBuild && workspaces.status === "ready" && currentWorkspaceId === null;
  const signIn = useSignIn();
  const active =
    workspaces.status === "ready"
      ? workspaces.workspaces.find((w) => w.workspaceId === currentWorkspaceId && w.showOnPhone)
      : undefined;
  const visible = useVisible();
  const focused = useIsFocused();
  const insets = useSafeAreaInsets();
  const { fontScale, width } = useWindowDimensions();
  const [selection, setSelection] = useState<string | null>(null);
  const [sheet, setSheet] = useState<"canvases" | "library" | Target | { adding: string } | null>(
    null,
  );
  const stage = useRef<ScrollViewInstance>(null);
  const reduced = useReducedMotion();
  const [dock, setDock] = useState(0);
  const register = useContext(SetToastDock);
  useEffect(
    () => (focused && dock ? register({ height: dock, openedOffset: 0 }) : undefined),
    [register, focused, dock],
  );
  const { workspaceId, instance, refresh, recheck, confirmFirst } = home;
  const landing = useCaptureLanding(workspaceId, visible);
  const current =
    active &&
    data?.isOpen() &&
    signIn.isCurrent() &&
    data.instance === instance &&
    data.workspaceId === workspaceId &&
    active.workspaceId === workspaceId;
  // What shows comes from what the phone last read. `selected` and `canvas` are the same canvas once the server has
  // confirmed it, and everything that writes or opens the Room takes only those.
  const entries = current ? home.drawn : [];
  const drawn =
    home.status === "ready" || selection === null
      ? selectedCanvas(entries, selection)
      : entries.find((entry) => entry.id === selection);
  const selected =
    current && home.status === "ready"
      ? home.canvases.find((entry) => entry.id === drawn?.id)
      : undefined;
  const canvas = selected?.status === "ready" ? selected : null;
  const [editing, edit] = useState<ReadyCanvas | null>(null);
  const shownLayout = drawn?.status === "ready" ? drawn.layout : undefined;
  const layout = current && editing ? editing.layout : shownLayout;
  const selectedId = drawn?.status === "ready" ? drawn.id : undefined;
  useEffect(() => {
    if (selectedId) setSelection(selectedId);
  }, [selectedId]);
  const latest = useLatest(layout);
  const cards = useMemo(() => (layout ? shownCards(layout) : []), [layout]);
  const input = useMemo(
    () => (layout && workspaceId && instance !== null ? { workspaceId, instance, cards } : null),
    [layout, cards, workspaceId, instance],
  );
  const sources = useCanvasSources(input, setSheet);
  // Subscribing opens a cold inventory. Recheck it on every return to the overview.
  const shown = useRef(false);
  useEffect(() => {
    if (!visible) return;
    if (shown.current) void recheck();
    shown.current = true;
  }, [visible, recheck]);
  // A sheet closes as the canvas leaves the screen, but for one with a web page over it, which would close the page too.
  const keepsSheet = visible || sources.browsing();
  useEffect(() => {
    if (!keepsSheet) setSheet(null);
  }, [keepsSheet]);
  const latestSources = useLatest(sources);
  const sheetOpen = sheet !== null;
  useEffect(
    () => (sheetOpen ? () => latestSources.current.sheetClosed() : undefined),
    [sheetOpen, latestSources],
  );
  const retry = () => {
    void refresh();
    sources.refresh();
  };
  const open = (cardId?: string) => {
    if (
      !visible ||
      !layout ||
      !workspaceId ||
      instance === null ||
      latest.current !== layout ||
      !data?.isOpen() ||
      !signIn.isCurrent()
    )
      return;
    // Safari presents from the top sheet. Keep Library mounted until the person returns.
    if (!cardId || sources.source(cardId).kind !== "browser") setSheet(null);
    if (cardId !== undefined) {
      taps.cancel();
      sources.open(cardId);
    } else if (canvas)
      openRoom({
        workspaceId,
        instance,
        canvasId: canvas.id,
        channelName: canvas.layout.channelName,
        canvasTitle: canvas.layout.title,
        roomId: canvas.roomId,
        groupId: canvas.groupId,
      });
  };
  const rows = useMemo(
    () => canvasRows(cards, width - 36 - insets.left - insets.right, fontScale),
    [cards, width, insets.left, insets.right, fontScale],
  );
  const colors = { backgroundColor: theme.raised, borderColor: theme.line };
  const writable = Boolean(current && (sampleBuild || canWriteFiles(data, active)));
  // Keep the original destination and native sheet through a refresh or a trip to copy a link.
  const [captureFrom, setCaptureFrom] = useState<{
    from: "picker" | "library";
    destination?: CaptureHome;
  } | null>(null);
  const captureSheet = useQuickCaptureSheet({
    open: captureFrom !== null,
    destination: captureFrom?.destination,
    onClose: () => setCaptureFrom(null),
  });
  const picker = sheet !== null && typeof sheet === "object" && "roomId" in sheet ? sheet : null;
  const adding =
    sheet !== null && typeof sheet === "object" && "adding" in sheet ? sheet.adding : null;
  const loadingId =
    selected?.status === "loading" ? selected.id : home.status === "loading" ? selection : null;
  const widget = useAddWidget(
    canvas,
    writable && !editing && !choosingWorkspace,
    picker,
    setSheet,
    loadingId,
  );
  const [reveal, setReveal] = useState<{ id: string; y: number } | null>(null);
  useEffect(() => {
    if (!reveal || reveal.id !== widget.added || !widget.toastHeight) return;
    stage.current?.scrollTo({ y: Math.max(0, reveal.y - STAGE_PAD), animated: !reduced });
    setReveal(null);
  }, [reveal, widget.added, widget.toastHeight, reduced]);
  const create = useNewCanvas(writable && !widget.saving, home, widget.beginCreation, setSelection);
  const unfinished = selected?.status === "unfinished" ? selected : null;
  const canCreate = create.canStart;
  const confirming = home.status === "loading" || selected?.status === "loading";
  const busy =
    create.saving || widget.saving || choosingWorkspace || workspaces.status === "loading";
  const loading = busy || confirming;
  // Where the rows of the list on screen are, so a changed widget counts as seen only once it has been there. It starts
  // over with the list: for another canvas, and on a return from Arrange.
  const stageKey = drawn?.id ?? selection ?? "empty";
  const arranging = editing !== null;
  const place = useMemo(
    () => ({
      rows: new Map<string, Extent>(),
      waiting: null as WaitingRoom | null,
      y: 0,
      height: 0,
    }),
    [stageKey, arranging],
  );
  const [menuOpen, setMenuOpen] = useState(false);
  const uncovered =
    visible &&
    sheet === null &&
    captureFrom === null &&
    !arranging &&
    !menuOpen &&
    !sources.browsing() &&
    !busy;
  const cleared = useRef(false);
  const [edge, setEdge] = useState<"up" | "down" | null>(null);
  const look = useLatest(() => {
    if (!cleared.current || !shownLayout) return;
    if (place.waiting) setEdge(roomJump(place.waiting, place)?.edge ?? null);
    const ids = rows.flatMap((row) => {
      const at = place.rows.get(row[0]!.id);
      return at && onScreen(at, place) ? row.map((card) => card.id) : [];
    });
    if (ids.length > 0) sources.saw(ids);
  });
  // A moment after each commit, scroll or layout, when the rows have said where they are now.
  const looking = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lookSoon = useCallback(() => {
    looking.current ??= setTimeout(() => {
      looking.current = null;
      look.current();
    }, LOOK_MS);
  }, [look]);
  const trackRoom = useCallback(
    (room: WaitingRoom | null) => {
      place.waiting = room;
      setEdge(null);
      if (room) lookSoon();
    },
    [place, lookSoon],
  );
  useEffect(lookSoon);
  useEffect(() => {
    if (!uncovered) return;
    const timer = setTimeout(() => {
      cleared.current = true;
      lookSoon();
    }, UNCOVER_MS);
    return () => {
      clearTimeout(timer);
      cleared.current = false;
      setEdge(null);
    };
  }, [uncovered, lookSoon]);
  useEffect(
    () => () => {
      if (looking.current) clearTimeout(looking.current);
      looking.current = null;
    },
    [],
  );
  const failure = home.status === "error" || selected?.status === "error";
  // A new canvas is named after every other one, so it waits for them all.
  const naming =
    writable &&
    !busy &&
    (home.status === "loading" || home.canvases.some((entry) => entry.status === "loading"));
  const more = entries.length > (drawn ? 1 : 0) || canCreate || naming;
  const title = drawn
    ? nameOf(drawn, entries.indexOf(drawn))
    : entries.length > 0
      ? words.canvases
      : null;
  const { report, clear } = useFailureReport();
  const notice = "canvas-unconfirmed-" + instance;
  const taps = useConfirmedTaps({
    visible,
    canvasId: drawn?.id ?? null,
    confirmed: (control) =>
      control === "create"
        ? {
            ready: canCreate,
            checking: naming,
            failed: failure || home.canvases.some((entry) => entry.status === "error"),
          }
        : { ready: canvas !== null, checking: confirming, failed: failure },
    run(control) {
      if (control === "create") create.start();
      else if (control === "room") open();
      else if (writable) edit(canvas);
    },
    fail() {
      setSheet(null);
      report(notice, words.unconfirmed, undefined, retry);
    },
    confirmFirst,
  });
  // Closing a sheet takes back what was tapped in it and still waits.
  const closeSheet = () => {
    taps.cancel();
    setSheet(null);
  };
  const confirmed = canvas !== null;
  useEffect(() => (confirmed ? clear(notice) : undefined), [confirmed, clear, notice]);
  useEffect(() => () => clear(notice), [clear, notice]);
  useEffect(() => {
    if (adding === null) return;
    if (adding !== drawn?.id) setSheet(null);
    else if (canvas) setSheet(writable ? targetOf(canvas) : "library");
    else if (!confirming) setSheet("library");
  }, [adding, drawn?.id, canvas, writable, confirming]);
  const unreachable = useServerUnreachable() !== null;
  const problem = home.problem ?? (selected?.status === "error" ? selected.problem : null);
  const kept = useKeptContentProblem(problem, retry);
  const empty =
    home.problem === "offline"
      ? words.offline
      : failure
        ? words.failed
        : selected?.status === "invalid"
          ? words.invalid
          : selected?.status === "locked"
            ? words.locked
            : selected?.status === "room-unavailable"
              ? words.roomUnavailable
              : selected
                ? words.missing
                : home.status === "ready"
                  ? words.empty
                  : words.disconnected;
  const allWork = () => {
    setSheet(null);
    router.push("/home");
  };
  const side = { paddingLeft: 18 + insets.left, paddingRight: 18 + insets.right };
  const band = unreachable ? (
    <View style={styles.band}>
      <OfflineBand onRetry={retry} />
    </View>
  ) : null;
  const strip =
    kept && !unreachable ? (
      <Strip
        theme={theme}
        icon="failed"
        text={kept.text}
        action={noticesWords.tryAgain}
        onAction={retry}
      />
    ) : null;
  // The band says what is wrong and holds Try again, so an empty screen under it doesn't repeat them.
  const covered = unreachable && problem === "offline";
  if (editing && current) {
    const bound = matches(targetOf(editing), canvas);
    return (
      <View style={[styles.root, { backgroundColor: theme.bg }]}>
        <Paper />
        <Suspense fallback={<HoldScreen />}>
          <Arrange
            canvas={editing}
            writable={writable && bound}
            checking={writable && (loading || failure)}
            sources={sources}
            status={band ? <View style={styles.inset}>{band}</View> : strip}
            refresh={refresh}
            close={() => edit(null)}
          />
        </Suspense>
      </View>
    );
  }
  const here = picker && matches(picker, canvas) ? canvas : null;
  const captureRow =
    !sampleBuild && writable && active && !choosingWorkspace ? (
      <Pressable
        accessibilityRole="button"
        onPress={() => {
          setCaptureFrom({
            from: picker || adding ? "picker" : "library",
            destination: here
              ? {
                  id: active.workspaceId,
                  name: workspaceName(active),
                  canvas: { ...targetOf(here), title: here.layout.title },
                }
              : undefined,
          });
          closeSheet();
        }}
        android_ripple={ripple(theme)}
        style={({ pressed }) => [styles.choice, pressOpacity(pressed)]}
      >
        {here ? (
          <SquarePen size={22} color={theme.muted} />
        ) : (
          <Inbox size={22} color={theme.muted} />
        )}
        <View style={{ flex: 1 }}>
          <Text style={[styles.label, { color: theme.ink }]}>
            {active.photoCaptureAvailable === false
              ? workspaceWords.captureShortcut
              : workspaceWords.captureWithPhoto}
          </Text>
          <Text numberOfLines={1} style={{ fontSize: 15, color: theme.muted }}>
            {here ? words.recordOnCanvas(here.layout.title) : workspaceWords.captureDestination}
          </Text>
        </View>
      </Pressable>
    ) : null;
  const incoming = (card: { readonly reference: string }) => {
    const to = sources.target(card.reference);
    return to?.kind === "file" && to.path === INBOX_SCHEMA_PATH;
  };
  const room = { kind: taps.waiting === "room" ? "loading" : "room" } as const;
  const library = (
    <ScrollView contentContainerStyle={styles.list}>
      {sheet === "library" ? captureRow : null}
      {layout ? (
        <>
          <Widget compact source={room} onPress={() => taps.tap("room")} />
          {cards
            .filter((c) => c.reference !== "room")
            .map((c) => (
              <Widget
                key={c.id}
                compact
                source={sources.source(c.id)}
                sticky={c.sticky}
                onPress={() => open(c.id)}
              />
            ))}
        </>
      ) : null}
      {!sampleBuild ? <ActionPill label={workspaceWords.allWork} onPress={allWork} /> : null}
      {current ? <ActionPill label={words.refresh} onPress={retry} /> : null}
    </ScrollView>
  );
  return (
    <View
      onStartShouldSetResponderCapture={widget.captureRepeat}
      style={[styles.root, { backgroundColor: theme.bg }]}
    >
      <Paper />
      <View style={[styles.bar, side, { paddingTop: insets.top + 8 }]}>
        <SpringPressable
          disabled={sampleBuild}
          accessibilityRole={sampleBuild ? "header" : "button"}
          accessibilityLabel={
            active
              ? sampleBuild
                ? workspaceName(active)
                : words.switchHome(workspaceName(active))
              : accountWords.workspaces
          }
          android_ripple={ripple(theme)}
          onPress={() => router.push("/workspaces")}
          style={({ pressed }) => [styles.float, styles.home, colors, pressOpacity(pressed)]}
        >
          <DohcMark color={theme.ink} size={25} />
          <Text numberOfLines={1} style={[styles.label, { color: theme.ink }]}>
            {active ? workspaceName(active) : accountWords.workspaces}
          </Text>
          {sampleBuild ? null : <ChevronDown size={16} color={theme.muted} />}
        </SpringPressable>
        <Menu
          onOpen={() => {
            taps.cancel();
            setMenuOpen(true);
          }}
          onClose={() => setMenuOpen(false)}
        />
      </View>
      {shownLayout ? strip : null}
      <Sight>
        <ScrollView
          ref={stage}
          key={stageKey}
          scrollEventThrottle={LOOK_MS}
          onLayout={({ nativeEvent }) => {
            place.height = nativeEvent.layout.height;
            lookSoon();
          }}
          onScroll={({ nativeEvent }) => {
            place.y = nativeEvent.contentOffset.y;
            place.height = nativeEvent.layoutMeasurement.height;
            lookSoon();
          }}
          contentContainerStyle={[
            styles.stage,
            side,
            { paddingBottom: STAGE_PAD + widget.toastHeight },
          ]}
        >
          {band}
          {busy || (confirming && !shownLayout) ? (
            <HoldScreen />
          ) : !shownLayout ? (
            <View style={styles.empty}>
              {waitingForHome && workspaces.problem ? (
                <Text style={[styles.message, { color: theme.danger }]} accessibilityRole="alert">
                  {accountWords.problem(workspaces.problem, serverName(signIn.origin))}
                </Text>
              ) : currentWorkspaceId === null ? (
                <NoWorkspace />
              ) : covered ? null : (
                <Text style={[styles.message, { color: theme.muted }]}>
                  {unfinished ? words.unfinished(unfinished.title) : empty}
                </Text>
              )}
              {writable && unfinished ? (
                <ActionPill label={words.finish} onPress={() => create.finish(unfinished)} />
              ) : canCreate && !drawn ? (
                <ActionPill label={words.newCanvas} onPress={create.start} />
              ) : null}
              {currentWorkspaceId && !covered && (drawn || !canCreate) ? (
                <ActionPill label={noticesWords.tryAgain} onPress={retry} />
              ) : null}
              {!sampleBuild && data ? (
                <ActionPill label={workspaceWords.allWork} onPress={allWork} />
              ) : null}
              {!sampleBuild && !data ? (
                <ActionPill
                  label={sharingWords.receivedCanvases}
                  onPress={() => router.push("/received")}
                />
              ) : null}
              <ActionPill label={words.chats} onPress={() => router.push("/chats")} />
              {waitingForHome ? (
                <ActionPill label={noticesWords.tryAgain} onPress={reloadWorkspaces} />
              ) : null}
              {!sampleBuild && !data ? (
                <ActionPill
                  label={accountWords.settings}
                  onPress={() => router.push("/settings")}
                />
              ) : null}
            </View>
          ) : rows.length ? (
            rows.map((row) => (
              <View
                key={row[0]!.id}
                style={styles.row}
                onLayout={({ nativeEvent }) => {
                  place.rows.set(row[0]!.id, nativeEvent.layout);
                  lookSoon();
                  const id = widget.added;
                  if (id && row.some((card) => card.id === id))
                    setReveal({ id, y: nativeEvent.layout.y });
                }}
              >
                {row.map((card) => {
                  const isRoom = card.reference === "room";
                  const delta = card.bounds.y - Math.min(...row.map((c) => c.bounds.y));
                  const inset = Math.min(32, delta / 3);
                  const change = isRoom ? null : sources.change(card.id);
                  const widget = isRoom ? (
                    <RoomWidget
                      canvas={canvas}
                      workspaceId={workspaceId}
                      instance={instance}
                      visible={visible}
                      row={row[0]!.id}
                      inset={inset}
                      onWaiting={trackRoom}
                      source={room}
                      sticky={card.sticky}
                      onPress={() => taps.tap("room")}
                    />
                  ) : (
                    <Widget
                      source={sources.source(card.id)}
                      sticky={card.sticky}
                      change={change}
                      onShowChange={() => {
                        if (!visible || !current) return;
                        taps.cancel();
                        sources.openChange(card.id);
                      }}
                      onPress={() => open(card.id)}
                    />
                  );
                  return (
                    <Settles
                      key={card.id}
                      landed={change?.landed ?? false}
                      style={{
                        flex:
                          row.length > 1
                            ? Math.max(0.8, Math.min(1.2, card.bounds.width / 400))
                            : 1,
                        marginTop: inset,
                      }}
                    >
                      {incoming(card) ? (
                        <LandsOnCapture landing={landing}>{widget}</LandsOnCapture>
                      ) : (
                        widget
                      )}
                    </Settles>
                  );
                })}
              </View>
            ))
          ) : (
            <View style={styles.empty}>
              {writable &&
              data
                ?.state(views.files)
                .value?.some((f) => f.path === inkPath(canvasFolder(drawn!.id))) ? (
                <ActionPill label={words.drawing} onPress={() => taps.tap("arrange")} />
              ) : null}
              <ActionPill label={words.room} onPress={() => taps.tap("room")} />
            </View>
          )}
        </ScrollView>
        {uncovered && canvas && edge ? (
          <SpringPressable
            accessibilityRole="button"
            accessibilityLabel={`${agentStateWords.needsYou}. Scroll ${edge} to ${words.room}`}
            onPress={() => {
              const jump = roomJump(place.waiting, place);
              if (!stage.current || jump?.edge !== edge) return;
              taps.cancel();
              haptics.tick();
              stage.current.scrollTo({ y: jump.y, animated: !reduced });
            }}
            android_ripple={ripple(theme)}
            style={({ pressed }) => [
              styles.float,
              styles.jump,
              colors,
              edge === "up" ? { top: 8 } : { bottom: 8 + widget.toastHeight },
              pressOpacity(pressed),
            ]}
          >
            {edge === "up" ? (
              <ArrowUp size={18} color={theme.danger} />
            ) : (
              <ArrowDown size={18} color={theme.danger} />
            )}
            <Text numberOfLines={1} style={[styles.label, { color: theme.ink }]}>
              {agentStateWords.needsYou}
            </Text>
          </SpringPressable>
        ) : null}
      </Sight>
      {!create.saving && !widget.saving && (title || !sampleBuild) ? (
        <View
          onLayout={(e) => setDock(e.nativeEvent.layout.height)}
          style={[styles.bar, side, { paddingBottom: insets.bottom + 12 }]}
        >
          {title ? (
            <SpringPressable
              disabled={!more}
              accessibilityRole={more ? "button" : "header"}
              accessibilityLabel={more ? words.switchCanvas(title) : title}
              onPress={() => {
                taps.cancel();
                setSheet("canvases");
              }}
              android_ripple={ripple(theme)}
              style={({ pressed }) => [
                styles.float,
                styles.home,
                { marginRight: "auto" },
                colors,
                pressOpacity(pressed),
              ]}
            >
              <Layers size={19} color={theme.muted} />
              <Text numberOfLines={1} style={[styles.label, { color: theme.ink }]}>
                {title}
              </Text>
              {more ? <ChevronDown size={16} color={theme.muted} /> : null}
            </SpringPressable>
          ) : (
            <View />
          )}
          {shownLayout && writable ? (
            <SpringPressable
              accessibilityRole="button"
              accessibilityLabel={words.arrange}
              accessibilityState={{ busy: taps.waiting === "arrange" }}
              onPress={() => taps.tap("arrange")}
              android_ripple={ripple(theme)}
              style={({ pressed }) => [styles.float, styles.circle, colors, pressOpacity(pressed)]}
            >
              {taps.waiting === "arrange" ? (
                <ActivityIndicator color={theme.muted} />
              ) : (
                <Move size={22} color={theme.ink} />
              )}
            </SpringPressable>
          ) : null}
          {shownLayout || !sampleBuild ? (
            <SpringPressable
              accessibilityRole="button"
              accessibilityLabel={words.library}
              android_ripple={ripple(theme, false, theme.bg)}
              onPress={() => {
                taps.cancel();
                if (canvas && writable) setSheet(targetOf(canvas));
                else
                  setSheet(
                    drawn && shownLayout && writable && confirming
                      ? { adding: drawn.id }
                      : "library",
                  );
              }}
              style={({ pressed }) => [
                styles.circle,
                styles.add,
                { backgroundColor: theme.ink },
                pressOpacity(pressed),
              ]}
            >
              <SymbolView
                name="plus"
                size={24}
                tintColor={theme.bg}
                fallback={<Plus color={theme.bg} size={26} />}
              />
            </SpringPressable>
          ) : null}
        </View>
      ) : null}
      {captureFrom?.from === "picker" ||
      (keepsSheet && writable && adding !== null) ||
      (keepsSheet && writable && picker && (loadingId === picker.id || matches(picker, canvas))) ? (
        <AddWidget
          checking={adding !== null || loadingId === picker?.id}
          captureRow={captureRow}
          captureSheet={captureFrom?.from === "picker" ? captureSheet : null}
          placed={placedKeys(cards, sources.target)}
          library={library}
          add={widget.add}
          close={closeSheet}
        />
      ) : null}
      {captureFrom?.from === "library" ? (
        captureSheet
      ) : (
        <SheetModal
          open={keepsSheet && typeof sheet === "string"}
          title={sheet === "canvases" ? words.canvases : words.library}
          closeLabel={documentWords.close}
          onClose={closeSheet}
        >
          {sheet === "canvases" ? (
            <ScrollView contentContainerStyle={styles.list}>
              {canCreate || naming ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ busy: taps.waiting === "create" }}
                  onPress={() => taps.tap("create")}
                  android_ripple={ripple(theme)}
                  style={({ pressed }) => [styles.choice, pressOpacity(pressed)]}
                >
                  <Text style={[styles.label, { color: theme.ink }]}>{words.newCanvas}</Text>
                  {taps.waiting === "create" ? (
                    <ActivityIndicator color={theme.muted} />
                  ) : (
                    <Plus size={22} color={theme.ink} />
                  )}
                </Pressable>
              ) : null}
              {entries.map((entry, i) => (
                <Pressable
                  key={entry.id}
                  accessibilityRole="button"
                  accessibilityState={{ selected: entry === drawn }}
                  onPress={() => {
                    haptics.tick();
                    setSelection(entry.id);
                    closeSheet();
                  }}
                  android_ripple={ripple(theme)}
                  style={({ pressed }) => [styles.choice, pressOpacity(pressed)]}
                >
                  <Text style={[styles.label, { color: theme.ink }]}>{nameOf(entry, i)}</Text>
                  {entry === drawn ? <Check size={22} color={theme.ink} /> : null}
                </Pressable>
              ))}
            </ScrollView>
          ) : (
            library
          )}
        </SheetModal>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  bar: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    gap,
    paddingVertical: 8,
  },
  float: {
    minHeight: TOUCH,
    borderRadius: 24,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
    boxShadow: "0 3px 9px rgba(35,29,20,0.08)",
  },
  home: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    flexShrink: 1,
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  circle: {
    alignItems: "center",
    justifyContent: "center",
    width: TOUCH,
    height: TOUCH,
    borderRadius: TOUCH / 2,
    overflow: "hidden",
  },
  add: { width: 56, height: 56, borderRadius: 28, boxShadow: "0 4px 12px rgba(35,29,20,0.16)" },
  band: { borderRadius: 24, overflow: "hidden" },
  inset: { paddingHorizontal: 18 },
  unread: { position: "absolute", right: 7, top: 6, width: 9, height: 9, borderRadius: 5 },
  label: { fontSize: 17, flexShrink: 1, fontWeight: "600" },
  stage: { flexGrow: 1, paddingVertical: STAGE_PAD, gap },
  jump: {
    position: "absolute",
    alignSelf: "center",
    maxWidth: "90%",
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 14,
  },
  row: { flexDirection: "row", gap },
  empty: { flex: 1, justifyContent: "center", alignItems: "center", gap: 24, padding: 16 },
  message: { fontSize: 17, textAlign: "center" },
  list: { padding: 16, gap: 12 },
  choice: {
    minHeight: TOUCH + 10,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 8,
    gap,
  },
});
