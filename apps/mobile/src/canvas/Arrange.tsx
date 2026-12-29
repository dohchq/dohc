import { inkBounds, inkScene } from "@dohc/excalidraw-scene/canvas";
import { confirmWords } from "@dohc/interface-words/confirmations";
import { documentWords } from "@dohc/interface-words/documents";
import { canvasWords as words } from "@dohc/interface-words/workspace";
import { canvasFolder, inkPath, marker, type CanvasStroke } from "@dohc/workspace-contracts/canvas";
import { randomUUID } from "expo-crypto";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Pressable,
  StyleSheet,
  Text,
  View,
  useColorScheme,
  type GestureResponderEvent,
} from "react-native";
import { GestureDetector } from "react-native-gesture-handler";
import Animated, { useAnimatedStyle } from "react-native-reanimated";
import { SafeAreaView } from "react-native-safe-area-context";
import Svg, { G, Path } from "react-native-svg";
import { useAccountStores } from "../account/AccountProvider";
import { useBackCloses } from "../backCloses";
import { useAskDiscardEdits, choose } from "../confirm";
import { haptics } from "../haptics";
import * as Icons from "../icons";
import { ActionPill } from "../notices/ActionPill";
import { fileWriteOperations } from "../server/fileWrites";
import { views } from "../server/workspaceData";
import { useTheme } from "../theme";
import { TOUCH, pressOpacity, ripple } from "../touch";
import { useLatest } from "../useLatest";
import { useFailureNotice, useFailureReport, useView } from "../workspace/useView";
import * as arrangement from "./arrangement";
import type { Cards, DraftCard, Camera } from "./arrangement";
import { shownCards, type ConnectedCanvas } from "./connected/model";
import { AddWidget } from "./AddWidget";
import { ArrangedCard } from "./ArrangedCard";
import { CarriedInk, InkMarks, UnderCamera } from "./ArrangedInk";
import type { useCanvasSources } from "./sources/useCanvasSources";
import { useCanvasTouch } from "./useCanvasTouch";
import { widgetInfo, widgetBackground } from "./Widget";
import { SpringPressable } from "../SpringPressable";

type Props = {
  canvas: Extract<ConnectedCanvas, { status: "ready" }>;
  writable: boolean;
  checking: boolean;
  sources: ReturnType<typeof useCanvasSources>;
  /** Why the server can't confirm this canvas, with Try again. Null while nothing is wrong. */
  status: ReactNode;
  refresh(): Promise<void>;
  close(): void;
};

export default function Arrange(props: Props) {
  const { canvas, writable, checking, sources, status, refresh, close } = props;
  const { layout, id, objectId, roomId } = canvas;
  const { data, signIn, apps } = useAccountStores();
  const theme = useTheme();
  const dark = useColorScheme() === "dark";
  const [library, showLibrary] = useState(false);
  const { report, clear } = useFailureReport();
  const original = useMemo(() => shownCards(layout), [layout]);
  const askDiscardEdits = useAskDiscardEdits();
  const [history, setHistory] = useState<Cards[]>([original]);
  // The history as it is now. An edit can arrive before the last one draws.
  const edits = useRef(history);
  const latest = () => edits.current.at(-1)!;
  function record(next: Cards[]) {
    edits.current = next;
    setHistory(next);
  }
  const cards = history.at(-1)!;
  // The card off the canvas, `held` under a finger and then settling. `over` once it shows at its own place again.
  const [carried, carry] = useState<{
    id: string;
    turn: number;
    held: boolean;
    over: boolean;
  } | null>(null);
  const holding = !!carried?.held;
  const letGo = () => carry((c) => (c && !c.held ? { ...c, over: true } : c));
  const [selection, select] = useState<string>();
  const selected = cards.find((c) => c.id === selection);
  const info = (c: DraftCard) =>
    widgetInfo(
      c.choice?.display ?? (c.reference === "room" ? { kind: "room" } : sources.source(c.id)),
      theme,
    );
  const [frame, resize] = useState({ width: 0, height: 0 });
  // The camera shows everything until the person moves it.
  const showsAll = useRef(true);
  const folder = canvasFolder(id);
  const drawing = inkPath(folder);
  const files = useView(views.files).state;
  const file = files.value?.find((f) => f.path === drawing);
  const sketch = useView(useMemo(() => (file ? views.sketch(drawing) : null), [file, drawing]));
  useFailureNotice("canvas-ink-" + id, words.drawingFailed, sketch.state, sketch.retry, true);
  const scene = sketch.state.value;
  const [pen, setPen] = useState(false);
  const [strokes, setStrokes] = useState<CanvasStroke[]>([]);
  const [trace, setTrace] = useState<arrangement.Point[]>([]);
  const drawn = useMemo(
    () => strokes.map((s) => <Path key={s.id} d={arrangement.penPath(s.points)} />),
    [strokes],
  );
  const drawingId = useRef<string | null>(null);
  const drawingDraft = strokes.length > 0;
  const drawingMode = pen || drawingDraft;
  const canDraw =
    !!files.value &&
    !files.stale &&
    !files.problem &&
    (!file ||
      (scene?.kind === "sketch" &&
        scene.objectId === file.objectId &&
        !scene.readOnly &&
        !sketch.state.stale &&
        !sketch.state.problem));
  const marks = useMemo(
    () =>
      scene?.kind === "sketch" && scene.objectId === file?.objectId
        ? inkScene(scene.elements, cards, folder)
        : [],
    [scene, file, cards, folder],
  );
  const area = useMemo(
    () =>
      inkBounds([
        ...cards.map((c) => c.bounds),
        ...marks.map((m) => m.box),
        ...strokes.flatMap((s) => s.points.map((p) => ({ ...p, width: 0, height: 0 }))),
      ]),
    [cards, marks, strokes],
  );
  const [saving, setSaving] = useState(false);
  const [refused, setStale] = useState(false);
  const stale = refused || (!writable && !checking);
  const pending = useRef<string | null>(null);
  // A lost reply can mean the first save already created the file. Retry that request intact.
  const retryDrawing = drawingDraft && !!pending.current && !refused && !saving;
  const busy = useRef(false);
  const alive = useRef(false);
  const canSave = useLatest(writable);
  const delta = useMemo(() => arrangement.changes(original, cards), [original, cards]);
  const added = useMemo(() => arrangement.additions(cards), [cards]);
  const moved = delta.length + added.length > 0;
  const dirty = moved || drawingDraft;
  const notice = "canvas-save-" + id;
  useLayoutEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      clear(notice);
    };
  }, [clear, notice]);
  function commit(next: Cards) {
    if (arrangement.changes(original, next).length > 256) {
      report(notice, words.limit, undefined);
      return false;
    }
    pending.current = null;
    clear(notice);
    record([...edits.current.slice(-49), next]);
    return true;
  }
  async function leave(reload = false) {
    if (!alive.current || busy.current) return;
    const now = latest();
    const edited = arrangement.changes(original, now).length + arrangement.additions(now).length;
    if ((edited || drawingDraft) && !(await askDiscardEdits())) return;
    if (!alive.current || busy.current) return;
    if (reload || refused) data?.invalidate(views.sketch(drawing));
    if (reload) void refresh();
    close();
  }
  useBackCloses(!library || stale, () => void leave());
  async function save() {
    if (!data?.isOpen() || !signIn?.isCurrent()) return;
    if (busy.current || !canSave.current || !alive.current) return;
    let requestId = (pending.current ??= randomUUID());
    const valid = () =>
      alive.current && pending.current === requestId && data.isOpen() && signIn.isCurrent();
    busy.current = true;
    setSaving(true);
    clear(notice);
    try {
      const ops = fileWriteOperations(signIn.client, data.workspaceId);
      const send = (sent: Cards) => {
        const target = { requestId, id, objectId, roomId, channelName: layout.channelName };
        if (drawingDraft)
          return ops.drawCanvas({ ...target, drawingId: drawingId.current, strokes });
        const added = arrangement.additions(sent);
        return ops.arrangeCanvas({
          ...target,
          changes: arrangement.changes(original, sent),
          ...(added.length ? { additions: added } : {}),
        });
      };
      let sent: Cards = latest();
      let left: readonly string[] = [];
      let result = await send(sent);
      if (!valid()) return;
      // The server refuses the whole save for an added App that is no longer approved as it was when added. Read the
      // catalog again, and save once more with each added App as it is now and one no longer approved left out.
      if (
        !result.ok &&
        !drawingDraft &&
        apps &&
        arrangement.additions(sent).some((a) => a.source.kind === "app")
      ) {
        await apps.refresh();
        if (!valid()) return;
        const { apps: catalog, problem } = apps.state();
        const now =
          problem || !catalog
            ? null
            : arrangement.approvedNow(sent, arrangement.appChoices(catalog));
        if (now) {
          ({ cards: sent, left } = now);
          requestId = pending.current = randomUUID();
          record([...edits.current.slice(-49), now.cards]);
          // The left-off Apps were the only moves: nothing is left to save.
          if (!arrangement.changes(original, sent).length && !arrangement.additions(sent).length) {
            for (const name of left)
              report(`${notice}-left:${name}`, words.leftOff(name), undefined);
            close();
            return;
          }
          result = await send(sent);
          if (!valid()) return;
        }
      }
      if (!result.ok) {
        setStale(true);
        report(notice, words.outdated, undefined, () => void leave(true));
        return;
      }
      if (drawingDraft) {
        if (result.path !== drawing || (drawingId.current && result.objectId !== drawingId.current))
          throw Error();
        await Promise.all([data.refresh(views.files), data.refresh(views.sketch(drawing))]);
        if (!valid()) return;
        haptics.tick();
        close();
        return;
      }
      if (result.objectId !== objectId || result.path !== marker(id)) throw Error();
      const view = views.canvas(id, objectId);
      await data.refresh(view);
      if (!valid()) return;
      const { value, problem, stale } = data.state(view);
      if (problem || stale) void refresh();
      const saved = !problem && !stale && value?.status === "ready" ? value.layout.cards : [];
      for (const name of left) report(`${notice}-left:${name}`, words.leftOff(name), undefined);
      if (!arrangement.placedAll(saved, arrangement.additions(sent)))
        report(notice + "-placement", words.checkPlacement, undefined);
      else if (!left.length) haptics.tick();
      close();
    } catch {
      if (valid())
        // The latest save, which sends the draft as it is now: a save may have changed it.
        report(notice, words.saveFailed, undefined, () => {
          if (valid()) void saveLatest.current();
        });
    } finally {
      busy.current = false;
      if (valid()) setSaving(false);
    }
  }
  const saveLatest = useLatest(save);
  const ordered = useMemo(
    () => [...cards].sort((a, b) => (a.id === selection ? 1 : b.id === selection ? -1 : a.z - b.z)),
    [cards, selection],
  );
  const touch = useCanvasTouch({
    enabled: !saving && !drawingMode,
    movable: !stale,
    boxes: useMemo(() => ordered.map((c) => ({ ...c.bounds, id: c.id })), [ordered]),
    content: area,
    frame,
    tapped: select,
    looked: () => {
      showsAll.current = false;
    },
    lifted: (card, turn) => {
      select(card);
      carry({ id: card, turn, held: true, over: false });
    },
    dropped: (card, to, apply, turn) => {
      carry({ id: card, turn, held: false, over: false });
      const from = latest().find((c) => c.id === card)?.bounds;
      if (!from || (from.x === to.x && from.y === to.y)) return;
      if (apply && !stale && !busy.current && commit(arrangement.putAt(latest(), card, to)))
        haptics.landed();
      else touch.putBack(turn, { x: from.x, y: from.y });
    },
    settled: (card, at, turn) => {
      const place = latest().find((c) => c.id === card)?.bounds;
      // A refused card has yet to go back.
      if (place && (place.x !== at.x || place.y !== at.y)) return;
      carry((c) => (c?.turn === turn ? { ...c, over: true } : c));
    },
  });
  const { camera, carry: carriedAt } = touch;
  const { release, look: lookAt } = touch;
  const carriedId = carried?.over ? undefined : carried?.id;
  const over = carried?.over ? carried.turn : 0;
  // After the cards' own effects, which hand their new places to the UI thread.
  useEffect(() => {
    if (over) release(over);
  }, [over, release]);
  const carriedInk = useMemo(() => {
    if (!carriedId || scene?.kind !== "sketch" || !marks.length) return null;
    const ends = ({ bind }: (typeof marks)[number]) => [bind?.start?.id, bind?.end?.id];
    const ids = new Set(marks.filter((m) => ends(m).includes(carriedId)).map((m) => m.id));
    // An arrow's label follows it.
    for (const m of marks) if (m.containerId && ids.has(m.containerId)) ids.add(m.id);
    if (!ids.size) return null;
    return {
      elements: scene.elements.filter((e) => ids.has(e.id)),
      rest: marks.filter((m) => !ids.has(m.id)),
    };
  }, [carriedId, scene, marks]);
  const showAll = useLatest(() => lookAt(arrangement.fit(frame, area)));
  useLayoutEffect(() => {
    if (showsAll.current && frame.width) showAll.current();
  }, [frame, area, showAll]);
  function fitAll() {
    showsAll.current = true;
    showAll.current();
  }
  const look = (to: Camera) => {
    showsAll.current = false;
    lookAt(to);
  };
  const zoomBy = (by: number) => {
    showsAll.current = false;
    touch.zoomBy(by);
  };
  // While drawing, the canvas's own touch handling is off and these move the pen and the camera.
  const drag = useRef<{
    x: number;
    y: number;
    camera: Camera;
    distance?: number;
    panned?: boolean;
    points?: arrangement.Point[];
  } | null>(null);
  function start({ nativeEvent: e }: GestureResponderEvent) {
    if (retryDrawing) {
      report(notice, words.saveFailed, undefined, () => void save());
      return;
    }
    const from = { x: e.pageX, y: e.pageY, camera: touch.where() };
    if (!pen || stale) {
      drag.current = from;
      return;
    }
    if (strokes.length >= 100 || strokes.reduce((n, s) => n + s.points.length, 0) > 78000) {
      report(notice, words.strokeLimit, undefined);
      return;
    }
    showsAll.current = false;
    const points = [arrangement.penPoint(from.camera, e.locationX, e.locationY)];
    drag.current = { ...from, points };
    setTrace(points);
  }
  function move({ nativeEvent: e }: GestureResponderEvent) {
    const d = drag.current;
    if (!d) return;
    const [a, b] = e.touches;
    if (a && b) {
      const distance = Math.hypot(a.pageX - b.pageX, a.pageY - b.pageY);
      d.points = undefined;
      setTrace([]);
      d.distance ??= Math.max(1, distance);
      look(
        arrangement.magnify(d.camera, distance / d.distance, {
          x: (a.locationX + b.locationX) / 2,
          y: (a.locationY + b.locationY) / 2,
        }),
      );
      return;
    }
    if (d.distance) return;
    if (d.points) {
      arrangement.sampleStroke(
        d.points,
        arrangement.penPoint(d.camera, e.locationX, e.locationY),
        d.camera.zoom,
      );
      setTrace([...d.points]);
      return;
    }
    const dx = e.pageX - d.x,
      dy = e.pageY - d.y;
    if (Math.hypot(dx, dy) < 4 && !d.panned) return;
    d.panned = true;
    look({ ...d.camera, x: d.camera.x + dx, y: d.camera.y + dy });
  }
  function finish(apply: boolean) {
    const points = drag.current?.points;
    if (apply && points && points.length > 1) {
      const stroke = { id: randomUUID(), points };
      pending.current = null;
      clear(notice);
      setStrokes((s) => [...s, stroke]);
    }
    setTrace([]);
    drag.current = null;
  }
  const controlsDisabled = saving || holding || trace.length > 0;
  const action = (
    Icon: Icons.LucideIcon,
    label: string,
    run: () => void,
    disabled = false,
    active = false,
  ) => (
    <SpringPressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={active ? { selected: true } : undefined}
      disabled={disabled || controlsDisabled}
      onPress={run}
      android_ripple={ripple(theme)}
      style={({ pressed }) => [
        styles.button,
        active && { backgroundColor: theme.accent },
        pressOpacity(pressed),
      ]}
    >
      <Icon size={21} color={active ? theme.bg : disabled ? theme.outline : theme.ink} />
    </SpringPressable>
  );
  const nudge = (x: number, y: number) => {
    if (!selected) return;
    showsAll.current = false;
    touch.stop();
    letGo();
    commit(arrangement.shifted(latest(), selected.id, x * 16, y * 16));
  };
  const bar = { backgroundColor: theme.raised, borderColor: theme.line };
  const pick = async () => {
    const index = await choose({
      title: words.select,
      options: cards.map((c) => ({ label: info(c).name })),
    });
    const card = index === null ? null : cards[index];
    if (card && alive.current) {
      select(card.id);
      showsAll.current = false;
      touch.centerOn(card.bounds);
    }
  };
  const world = useAnimatedStyle(() => ({
    transform: [{ translateX: camera.x.value }, { translateY: camera.y.value }],
  }));
  return (
    <SafeAreaView style={{ flex: 1, paddingVertical: 8 }}>
      {library && !stale ? (
        <AddWidget
          placed={arrangement.placedKeys(cards, sources.target)}
          close={() => showLibrary(false)}
          add={(choice) => {
            const card = arrangement.place(latest(), choice, randomUUID());
            commit([...latest(), card]);
            select(card.id);
            showsAll.current = true;
            showLibrary(false);
          }}
        />
      ) : null}
      <View style={[styles.bar, { justifyContent: "space-between", paddingHorizontal: 14 }]}>
        <ActionPill label={confirmWords.cancel} onPress={() => void leave()} disabled={saving} />
        <Text numberOfLines={1} style={[styles.name, { color: theme.ink }]}>
          {layout.title}
        </Text>
        <ActionPill
          label={stale ? words.reload : documentWords.save}
          onPress={() => (stale ? void leave(true) : void save())}
          busy={saving}
          disabled={!stale && (!writable || !dirty || holding || trace.length > 0)}
        />
      </View>
      {status}
      {scene?.kind === "sketch" && scene.readOnly ? (
        <Text style={{ color: theme.ink, textAlign: "center" }}>{words.drawingConflict}</Text>
      ) : file && scene && scene.kind !== "sketch" ? (
        <ActionPill label={words.drawingFailed} onPress={sketch.retry} />
      ) : null}
      <GestureDetector gesture={touch.gesture}>
        <View
          style={{ flex: 1, overflow: "hidden" }}
          onLayout={({ nativeEvent: { layout: l } }) => {
            showsAll.current = true;
            resize(l);
          }}
          onStartShouldSetResponder={() => drawingMode && !saving}
          onResponderGrant={start}
          onResponderMove={move}
          onResponderRelease={() => finish(true)}
          onResponderTerminate={() => finish(false)}
        >
          <View pointerEvents="none" style={StyleSheet.absoluteFill}>
            <Animated.View style={[styles.world, world]}>
              {ordered.map((c) => {
                const { Icon, name, ink } = info(c);
                return (
                  <ArrangedCard
                    key={c.id}
                    id={c.id}
                    bounds={c.bounds}
                    name={name}
                    Icon={Icon}
                    ink={ink}
                    fill={widgetBackground(c.sticky, dark, theme)}
                    active={c === selected}
                    camera={camera}
                    carry={carriedAt}
                  />
                );
              })}
            </Animated.View>
            {marks.length || drawingMode ? (
              <Svg width="100%" height="100%">
                <UnderCamera camera={camera}>
                  <InkMarks marks={carriedInk?.rest ?? marks} />
                  {carriedInk && carriedId ? (
                    <CarriedInk
                      key={carriedId}
                      id={carriedId}
                      elements={carriedInk.elements}
                      cards={cards}
                      folder={folder}
                      carry={carriedAt}
                    />
                  ) : null}
                  <G fill="none" stroke={theme.ink} strokeWidth={3} strokeLinecap="round">
                    {drawn}
                    {trace.length > 1 ? <Path d={arrangement.penPath(trace)} /> : null}
                  </G>
                </UnderCamera>
              </Svg>
            ) : null}
          </View>
        </View>
      </GestureDetector>
      <View
        style={[styles.bar, styles.tools, bar]}
        pointerEvents={holding || trace.length ? "none" : "auto"}
      >
        {drawingDraft
          ? action(Icons.Move, words.pan, () => setPen(false), retryDrawing, !pen)
          : action(
              Icons.Plus,
              words.add,
              () => showLibrary(true),
              stale || pen || added.length >= 32,
            )}
        {action(
          Icons.Pencil,
          words.draw,
          () => {
            if (!pen && !drawingDraft) drawingId.current = file?.objectId ?? null;
            touch.stop();
            select(undefined);
            setPen(drawingDraft || !pen);
          },
          retryDrawing || (!pen && (moved || stale || !canDraw)),
          pen,
        )}
        {action(Icons.ZoomOut, words.zoomOut, () => zoomBy(0.7))}
        {action(Icons.Maximize, words.fit, fitAll)}
        {action(Icons.ZoomIn, words.zoomIn, () => zoomBy(1.4))}
        {action(
          Icons.Undo2,
          confirmWords.undo,
          () => {
            clear(notice);
            pending.current = null;
            if (drawingDraft) setStrokes((s) => s.slice(0, -1));
            else if (edits.current.length > 1) {
              letGo();
              record(edits.current.slice(0, -1));
            }
          },
          retryDrawing || (!drawingDraft && (pen || history.length < 2)),
        )}
      </View>
      <View
        style={[styles.bar, { paddingHorizontal: 8, gap: 2 }]}
        pointerEvents={holding || trace.length ? "none" : "auto"}
      >
        {drawingMode ? (
          <Text style={[styles.name, { color: theme.ink }]}>{pen ? words.pen : words.pan}</Text>
        ) : (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={selected ? info(selected).name : words.select}
            disabled={!cards.length || controlsDisabled}
            onPress={() => void pick()}
            android_ripple={ripple(theme)}
            style={({ pressed }) => [
              styles.bar,
              { flex: 1, minWidth: TOUCH },
              pressOpacity(pressed),
            ]}
          >
            <Text numberOfLines={1} style={[styles.name, { color: theme.ink }]}>
              {selected ? info(selected).name : words.select}
            </Text>
            <Icons.ChevronDown size={16} color={theme.muted} />
          </Pressable>
        )}
        {selected && !stale ? (
          <>
            {action(Icons.ArrowLeft, words.left, () => nudge(-1, 0))}
            {action(Icons.ArrowUp, words.up, () => nudge(0, -1))}
            {action(Icons.ArrowDown, words.down, () => nudge(0, 1))}
            {action(Icons.ArrowRight, words.right, () => nudge(1, 0))}
            {action(Icons.Trash2, words.remove, () => {
              letGo();
              commit(latest().filter((c) => c.id !== selected.id));
            })}
          </>
        ) : null}
      </View>
    </SafeAreaView>
  );
}
const styles = StyleSheet.create({
  bar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    minHeight: TOUCH + 8,
    gap: 4,
  },
  button: {
    width: TOUCH,
    height: TOUCH,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: TOUCH / 2,
    overflow: "hidden",
  },
  tools: {
    alignSelf: "center",
    borderRadius: 32,
    paddingHorizontal: 4,
    gap: 0,
    borderWidth: StyleSheet.hairlineWidth,
  },
  world: { position: "absolute", left: 0, top: 0 },
  name: { fontSize: 16, fontWeight: "600", flexShrink: 1 },
});
