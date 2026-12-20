import { accountWords } from "@dohc/interface-words/account";
import { documentWords } from "@dohc/interface-words/documents";
import { chatWords, noticesWords } from "@dohc/interface-words/notices";
import { sharingWords } from "@dohc/interface-words/sharing";
import { canvasWords as words, workspaceWords } from "@dohc/interface-words/workspace";
import { canvasFolder, inkPath } from "@dohc/workspace-contracts/canvas";
import { useIsFocused, useRouter } from "expo-router";
import { SymbolView } from "expo-symbols";
import { lazy, Suspense, useContext, useEffect, useMemo, useRef, useState } from "react";
import {
  Pressable,
  ScrollView,
  type ScrollViewInstance,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Svg, { Circle, Defs, Pattern, Rect } from "react-native-svg";
import { useAccount, useAccountStores, useSignIn } from "../account/AccountProvider";
import { workspaceName } from "../chats/workspaceName";
import { choose } from "../confirm";
import { useShowing, useVisible } from "../conversation/useVisible";
import { DohcMark } from "../DohcMark";
import { haptics } from "../haptics";
import { SheetModal } from "../home/FileNameSheet";
import { useQuickCaptureSheet } from "../home/QuickCaptureSheet";
import { Check, ChevronDown, Inbox, Layers, Menu as MenuIcon, Move, Plus } from "../icons";
import { ActionPill } from "../notices/ActionPill";
import { useNoticesUnread } from "../notices/NoticesState";
import { OfflineBand } from "../notices/OfflineBand";
import { SetToastDock } from "../notices/Toast";
import { sampleBuild } from "../sampleBuild";
import { canWriteFiles } from "../server/fileWrites";
import { serverName } from "../server/origin";
import { writesIn } from "../server/phoneWrites";
import { views } from "../server/workspaceData";
import { markLaunch } from "../startup";
import { useTheme } from "../theme";
import { pressOpacity, ripple, TOUCH } from "../touch";
import { useLatest } from "../useLatest";
import { HoldScreen, NoWorkspace } from "../workspace/ListStates";
import { useCanvasSession } from "./CanvasSession";
import { shownCards, type ConnectedCanvas } from "./connected";
import { canvasRows, gap, selectedCanvas } from "./overview";
import { useCanvasSources } from "./sources/useCanvasSources";
import { useChatsUnread } from "./useChatsUnread";
import { AddWidget } from "./AddWidget";
import { placedKeys } from "./arrangement";
import { targetOf, matches, type ReadyCanvas, type Target } from "./connected/widget";
import { useAddWidget } from "./useAddWidget";
import { useNewCanvas } from "./useNewCanvas";
import { Widget } from "./Widget";

const Arrange = lazy(() => import("./Arrange"));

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

function Menu() {
  const theme = useTheme();
  const router = useRouter();
  const { data } = useAccountStores();
  const signIn = useSignIn();
  const chats = useChatsUnread();
  const notices = useNoticesUnread();
  const showing = useShowing(useVisible());
  const open = async () => {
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
    const route = index === null ? null : items[index];
    if (route && stillHere() && signIn.isCurrent()) router.push(route.href);
  };
  return (
    <Pressable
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
    </Pressable>
  );
}

function nameOf(entry: ConnectedCanvas, index: number) {
  if (entry.status === "unfinished") return entry.title;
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
  const [sheet, setSheet] = useState<"canvases" | "library" | Target | null>(null);
  const stage = useRef<ScrollViewInstance>(null);
  const [dock, setDock] = useState(0);
  const register = useContext(SetToastDock);
  useEffect(
    () => (focused && dock ? register({ height: dock, openedOffset: 0 }) : undefined),
    [register, focused, dock],
  );
  const { workspaceId, instance, refresh, recheck } = home;
  const current =
    active &&
    data?.isOpen() &&
    signIn.isCurrent() &&
    !data.joined &&
    data.instance === instance &&
    data.workspaceId === workspaceId &&
    active.workspaceId === workspaceId;
  const entries = current && home.status === "ready" ? home.canvases : [];
  const selected = selectedCanvas(entries, selection);
  const canvas = selected?.status === "ready" ? selected : null;
  const [editing, edit] = useState<ReadyCanvas | null>(null);
  const layout = (current && editing ? editing : canvas)?.layout;
  const selectedId = canvas?.id;
  useEffect(() => {
    if (selectedId) setSelection(selectedId);
  }, [selectedId]);
  const latest = useLatest(layout);
  const cards = useMemo(() => (layout ? shownCards(layout) : []), [layout]);
  const input = useMemo(
    () =>
      visible && layout && workspaceId && instance !== null
        ? { workspaceId, instance, cards }
        : null,
    [visible, layout, cards, workspaceId, instance],
  );
  const sources = useCanvasSources(input, setSheet);
  // Subscribing opens a cold inventory. Recheck it on every return to the overview.
  const shown = useRef(false);
  useEffect(() => {
    if (!visible) {
      setSheet(null);
      return;
    }
    if (shown.current) void recheck();
    shown.current = true;
  }, [visible, recheck]);
  const retry = () => {
    void refresh();
    sources.refresh();
  };
  const open = (cardId?: string) => {
    if (
      !visible ||
      !canvas ||
      !workspaceId ||
      instance === null ||
      latest.current !== layout ||
      !data?.isOpen() ||
      !signIn.isCurrent()
    )
      return;
    // Safari presents from the top sheet. Keep Library mounted until the person returns.
    if (!cardId || sources.source(cardId).kind !== "browser") setSheet(null);
    if (cardId !== undefined) sources.open(cardId);
    else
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
  const writable = Boolean(current && (sampleBuild ? writesIn(data) : canWriteFiles(data, active)));
  // Incoming belongs to the home. A layout refresh or a trip to another app to copy a link
  // can close the picker, but must leave the draft and its native sheet mounted.
  const [captureFrom, setCaptureFrom] = useState<"picker" | "library" | null>(null);
  const captureSheet = useQuickCaptureSheet({
    open: captureFrom !== null,
    onClose: () => setCaptureFrom(null),
  });
  const picker = typeof sheet === "object" ? sheet : null;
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
    stage.current?.scrollTo({ y: Math.max(0, reveal.y - 24), animated: true });
    setReveal(null);
  }, [reveal, widget.added, widget.toastHeight]);
  const create = useNewCanvas(writable && !widget.saving, home, widget.beginCreation, setSelection);
  const unfinished = selected?.status === "unfinished" ? selected : null;
  const canCreate = create.canStart;
  const more = entries.length > 1 || canCreate;
  const title = selected ? nameOf(selected, entries.indexOf(selected)) : null;
  const loading =
    create.saving ||
    widget.saving ||
    choosingWorkspace ||
    workspaces.status === "loading" ||
    home.status === "loading" ||
    selected?.status === "loading";
  const failure = home.status === "error" || selected?.status === "error";
  const empty = data?.joined
    ? words.joined
    : home.problem === "offline"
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
            refresh={refresh}
            close={() => edit(null)}
          />
        </Suspense>
      </View>
    );
  }
  const captureRow =
    !sampleBuild && writable && active?.role === "owner" && !choosingWorkspace ? (
      <Pressable
        accessibilityRole="button"
        onPress={() => {
          setCaptureFrom(picker ? "picker" : "library");
          setSheet(null);
        }}
        android_ripple={ripple(theme)}
        style={({ pressed }) => [styles.choice, pressOpacity(pressed)]}
      >
        <Inbox size={22} color={theme.muted} />
        <Text style={[styles.label, { color: theme.ink, flex: 1 }]}>
          {workspaceWords.captureShortcut}
        </Text>
        <Text style={{ fontSize: 15, color: theme.muted, flexShrink: 1 }}>
          {workspaceWords.captureDestination}
        </Text>
      </Pressable>
    ) : null;
  const library = (
    <ScrollView contentContainerStyle={styles.list}>
      {sheet === "library" ? captureRow : null}
      {layout ? (
        <>
          <Widget compact source={{ kind: "room" }} onPress={() => open()} />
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
        <Pressable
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
        </Pressable>
        <Menu />
      </View>
      <ScrollView
        ref={stage}
        key={selected?.id ?? selection ?? "empty"}
        contentContainerStyle={[styles.stage, side, { paddingBottom: 24 + widget.toastHeight }]}
      >
        <OfflineBand onRetry={retry} />
        {loading ? (
          <HoldScreen />
        ) : !canvas ? (
          <View style={styles.empty}>
            {waitingForHome && workspaces.problem ? (
              <Text style={[styles.message, { color: theme.danger }]} accessibilityRole="alert">
                {accountWords.problem(workspaces.problem, serverName(signIn.origin))}
              </Text>
            ) : currentWorkspaceId === null ? (
              <NoWorkspace />
            ) : (
              <Text style={[styles.message, { color: theme.muted }]}>
                {unfinished ? words.unfinished(unfinished.title) : empty}
              </Text>
            )}
            {writable && unfinished ? (
              <ActionPill label={words.finish} onPress={() => create.finish(unfinished)} />
            ) : canCreate && !selected ? (
              <ActionPill label={words.newCanvas} onPress={create.start} />
            ) : null}
            {currentWorkspaceId && !data?.joined && (selected || !canCreate) ? (
              <ActionPill label={noticesWords.tryAgain} onPress={retry} />
            ) : null}
            {!sampleBuild && data ? (
              <ActionPill label={workspaceWords.allWork} onPress={allWork} />
            ) : null}
            {!sampleBuild && (!data || data.joined) ? (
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
              <ActionPill label={accountWords.settings} onPress={() => router.push("/settings")} />
            ) : null}
          </View>
        ) : rows.length ? (
          rows.map((row) => (
            <View
              key={row[0]!.id}
              style={styles.row}
              onLayout={({ nativeEvent }) => {
                const id = widget.added;
                if (id && row.some((card) => card.id === id))
                  setReveal({ id, y: nativeEvent.layout.y });
              }}
            >
              {row.map((card) => {
                const room = card.reference === "room";
                const delta = card.bounds.y - Math.min(...row.map((c) => c.bounds.y));
                return (
                  <View
                    key={card.id}
                    style={{
                      flex:
                        row.length > 1 ? Math.max(0.8, Math.min(1.2, card.bounds.width / 400)) : 1,
                      marginTop: Math.min(32, delta / 3),
                    }}
                  >
                    <Widget
                      source={room ? { kind: "room" } : sources.source(card.id)}
                      sticky={card.sticky}
                      onPress={() => open(room ? undefined : card.id)}
                    />
                  </View>
                );
              })}
            </View>
          ))
        ) : (
          <View style={styles.empty}>
            {writable &&
            data
              ?.state(views.files)
              .value?.some((f) => f.path === inkPath(canvasFolder(canvas.id))) ? (
              <ActionPill label={words.drawing} onPress={() => edit(canvas)} />
            ) : null}
            <ActionPill label={words.room} onPress={() => open()} />
          </View>
        )}
      </ScrollView>
      {!create.saving && !widget.saving && (title || !sampleBuild) ? (
        <View
          onLayout={(e) => setDock(e.nativeEvent.layout.height)}
          style={[styles.bar, side, { paddingBottom: insets.bottom + 12 }]}
        >
          {title ? (
            <Pressable
              disabled={!more}
              accessibilityRole={more ? "button" : "header"}
              accessibilityLabel={more ? words.switchCanvas(title) : title}
              onPress={() => setSheet("canvases")}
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
            </Pressable>
          ) : (
            <View />
          )}
          {canvas && writable ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={words.arrange}
              onPress={() => edit(canvas)}
              android_ripple={ripple(theme)}
              style={({ pressed }) => [styles.float, styles.circle, colors, pressOpacity(pressed)]}
            >
              <Move size={22} color={theme.ink} />
            </Pressable>
          ) : null}
          {canvas || !sampleBuild ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={words.library}
              android_ripple={ripple(theme, false, theme.bg)}
              onPress={() => setSheet(canvas && writable ? targetOf(canvas) : "library")}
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
            </Pressable>
          ) : null}
        </View>
      ) : null}
      {captureFrom === "picker" ||
      (visible && writable && picker && (loadingId === picker.id || matches(picker, canvas))) ? (
        <AddWidget
          checking={loadingId === picker?.id}
          captureRow={captureRow}
          captureSheet={captureFrom === "picker" ? captureSheet : null}
          placed={placedKeys(cards, sources.target)}
          library={library}
          add={widget.add}
          close={() => setSheet(null)}
        />
      ) : null}
      {captureFrom === "library" ? (
        captureSheet
      ) : (
        <SheetModal
          open={visible && typeof sheet === "string"}
          title={sheet === "canvases" ? words.canvases : words.library}
          closeLabel={documentWords.close}
          onClose={() => setSheet(null)}
        >
          {sheet === "canvases" ? (
            <ScrollView contentContainerStyle={styles.list}>
              {canCreate ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={create.start}
                  android_ripple={ripple(theme)}
                  style={({ pressed }) => [styles.choice, pressOpacity(pressed)]}
                >
                  <Text style={[styles.label, { color: theme.ink }]}>{words.newCanvas}</Text>
                  <Plus size={22} color={theme.ink} />
                </Pressable>
              ) : null}
              {entries.map((entry, i) => (
                <Pressable
                  key={entry.id}
                  accessibilityRole="button"
                  accessibilityState={{ selected: entry === selected }}
                  onPress={() => {
                    haptics.tick();
                    setSelection(entry.id);
                    setSheet(null);
                  }}
                  android_ripple={ripple(theme)}
                  style={({ pressed }) => [styles.choice, pressOpacity(pressed)]}
                >
                  <Text style={[styles.label, { color: theme.ink }]}>{nameOf(entry, i)}</Text>
                  {entry === selected ? <Check size={22} color={theme.ink} /> : null}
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
  unread: { position: "absolute", right: 7, top: 6, width: 9, height: 9, borderRadius: 5 },
  label: { fontSize: 17, flexShrink: 1, fontWeight: "600" },
  stage: { flexGrow: 1, paddingVertical: 24, gap },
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
