import { inkBounds, inkPathData, inkScene } from "@dohc/excalidraw-scene/canvas";
import { confirmWords } from "@dohc/interface-words/confirmations";
import { documentWords } from "@dohc/interface-words/documents";
import { canvasWords as words } from "@dohc/interface-words/workspace";
import { canvasFolder, inkPath, marker, type CanvasStroke } from "@dohc/workspace-contracts/canvas";
import { randomUUID } from "expo-crypto";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Pressable,
  StyleSheet,
  Text,
  View,
  useColorScheme,
  type GestureResponderEvent,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import Svg, { G, Path, Text as Label } from "react-native-svg";
import { useAccountStores } from "../account/AccountProvider";
import { useBackCloses } from "../backCloses";
import { askDiscardEdits, choose } from "../confirm";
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
import type { useCanvasSources } from "./sources/useCanvasSources";
import { widgetInfo, widgetBackground } from "./Widget";

type Props = {
  canvas: Extract<ConnectedCanvas, { status: "ready" }>;
  writable: boolean;
  checking: boolean;
  sources: ReturnType<typeof useCanvasSources>;
  adding: boolean;
  refresh(): Promise<void>;
  close(): void;
};

export default function Arrange(props: Props) {
  const { canvas, writable, checking, sources, adding, refresh, close } = props;
  const { layout, id, objectId, roomId } = canvas;
  const { data, signIn, apps } = useAccountStores();
  const theme = useTheme();
  const dark = useColorScheme() === "dark";
  const [library, showLibrary] = useState(adding);
  const { report, clear } = useFailureReport();
  const original = useMemo(() => shownCards(layout), [layout]);
  const [history, setHistory] = useState<Cards[]>([original]);
  const [preview, setPreview] = useState<Cards | null>(null);
  const draft = history.at(-1)!;
  const cards = preview ?? draft;
  const [selection, select] = useState<string>();
  const selected = cards.find((c) => c.id === selection);
  const info = (c: DraftCard) =>
    widgetInfo(
      c.choice?.display ?? (c.reference === "room" ? { kind: "room" } : sources.source(c.id)),
      theme,
    );
  const [frame, resize] = useState({ width: 0, height: 0 });
  const [view, look] = useState<Camera>();
  const folder = canvasFolder(id);
  const drawing = inkPath(folder);
  const files = useView(views.files).state;
  const file = files.value?.find((f) => f.path === drawing);
  const sketch = useView(useMemo(() => (file ? views.sketch(drawing) : null), [file, drawing]));
  useFailureNotice("canvas-ink-" + id, words.drawingFailed, sketch.state, sketch.retry);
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
  const camera =
    view ??
    arrangement.fit(
      frame,
      inkBounds([
        ...cards.map((c) => c.bounds),
        ...marks.map((m) => m.box),
        ...strokes.flatMap((s) => s.points.map((p) => ({ ...p, width: 0, height: 0 }))),
      ]),
    );
  const { zoom } = camera;
  const [saving, setSaving] = useState(false);
  const [refused, setStale] = useState(false);
  const stale = refused || (!writable && !checking);
  const pending = useRef<string | null>(null);
  // A lost reply can mean the first save already created the file. Retry that request intact.
  const retryDrawing = drawingDraft && !!pending.current && !refused && !saving;
  const busy = useRef(false);
  const alive = useRef(false);
  const canSave = useLatest(writable);
  const delta = useMemo(() => arrangement.changes(original, draft), [original, draft]);
  const added = useMemo(() => arrangement.additions(draft), [draft]);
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
    if (delta.length >= 256 && arrangement.changes(original, next).length > 256) {
      report(notice, words.limit, undefined);
      return;
    }
    pending.current = null;
    clear(notice);
    setHistory((h) => [...h.slice(-49), next]);
  }
  async function leave(reload = false) {
    if (!alive.current || busy.current) return;
    if (dirty && !(await askDiscardEdits())) return;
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
      const send = (cards: Cards) => {
        const target = { requestId, id, objectId, roomId, channelName: layout.channelName };
        if (drawingDraft)
          return ops.drawCanvas({ ...target, drawingId: drawingId.current, strokes });
        const added = arrangement.additions(cards);
        return ops.arrangeCanvas({
          ...target,
          changes: arrangement.changes(original, cards),
          ...(added.length ? { additions: added } : {}),
        });
      };
      let cards: Cards = draft;
      let left: readonly string[] = [];
      let result = await send(cards);
      if (!valid()) return;
      // The server refuses the whole save for an added App that is no longer approved as it was when added. Read the
      // catalog again, and save once more with each added App as it is now and one no longer approved left out.
      if (!result.ok && !drawingDraft && apps && added.some((a) => a.source.kind === "app")) {
        await apps.refresh();
        if (!valid()) return;
        const { apps: catalog, problem } = apps.state();
        const now =
          problem || !catalog
            ? null
            : arrangement.approvedNow(cards, arrangement.appChoices(catalog));
        if (now) {
          ({ cards, left } = now);
          requestId = pending.current = randomUUID();
          setHistory((h) => [...h.slice(-49), now.cards]);
          // The left-off Apps were the only moves: nothing is left to save.
          if (
            !arrangement.changes(original, cards).length &&
            !arrangement.additions(cards).length
          ) {
            for (const name of left)
              report(`${notice}-left:${name}`, words.leftOff(name), undefined);
            close();
            return;
          }
          result = await send(cards);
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
      if (!arrangement.placedAll(saved, arrangement.additions(cards)))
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
  const drag = useRef<{
    x: number;
    y: number;
    card?: string;
    camera: Camera;
    distance?: number;
    points?: arrangement.Point[];
  } | null>(null);
  function start({ nativeEvent: e }: GestureResponderEvent) {
    if (retryDrawing) {
      report(notice, words.saveFailed, undefined, () => void save());
      return;
    }
    if (drawingMode) {
      if (pen && !stale) {
        if (strokes.length >= 100 || strokes.reduce((n, s) => n + s.points.length, 0) > 78000) {
          report(notice, words.strokeLimit, undefined);
          return;
        }
        look(camera);
        const points = [arrangement.penPoint(camera, e.locationX, e.locationY)];
        drag.current = { x: e.pageX, y: e.pageY, camera, points };
        setTrace(points);
      } else drag.current = { x: e.pageX, y: e.pageY, camera };
      return;
    }
    const x = (e.locationX - camera.x) / zoom,
      y = (e.locationY - camera.y) / zoom;
    const card = [...ordered]
      .reverse()
      .find(({ bounds: b }) => x >= b.x && y >= b.y && x <= b.x + b.width && y <= b.y + b.height);
    select(card?.id);
    drag.current = { x: e.pageX, y: e.pageY, card: card?.id, camera };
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
      setPreview(null);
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
    if (Math.hypot(dx, dy) < 4 && !preview) return;
    if (d.card && !stale) {
      look(d.camera);
      setPreview(
        arrangement.shifted(
          draft,
          d.card,
          Math.round(dx / d.camera.zoom),
          Math.round(dy / d.camera.zoom),
        ),
      );
    } else look({ ...d.camera, x: d.camera.x + dx, y: d.camera.y + dy });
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
    if (apply && preview) commit(preview);
    setPreview(null);
    drag.current = null;
  }
  const action = (
    Icon: Icons.LucideIcon,
    label: string,
    run: () => void,
    disabled = false,
    active = false,
  ) => (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={active ? { selected: true } : undefined}
      disabled={disabled || saving}
      onPress={run}
      android_ripple={ripple(theme)}
      style={({ pressed }) => [
        styles.button,
        active && { backgroundColor: theme.accent },
        pressOpacity(pressed),
      ]}
    >
      <Icon size={21} color={active ? theme.bg : disabled ? theme.outline : theme.ink} />
    </Pressable>
  );
  const nudge = (x: number, y: number) => {
    if (!selected) return;
    look(camera);
    commit(arrangement.shifted(cards, selected.id, x * 16, y * 16));
  };
  const center = { x: frame.width / 2, y: frame.height / 2 };
  const bar = { backgroundColor: theme.raised, borderColor: theme.line };
  const pick = async () => {
    const index = await choose({
      title: words.select,
      options: cards.map((c) => ({ label: info(c).name })),
    });
    const card = index === null ? null : cards[index];
    if (card && alive.current) {
      select(card.id);
      const { x, y, width, height } = card.bounds;
      look({ zoom, x: center.x - (x + width / 2) * zoom, y: center.y - (y + height / 2) * zoom });
    }
  };
  return (
    <SafeAreaView style={{ flex: 1, paddingVertical: 8 }}>
      {library && !stale ? (
        <AddWidget
          placed={
            new Set(
              cards.flatMap((c) => {
                if (c.reference === "room") return ["room"];
                if (c.view && (c.view.kind !== "table" || c.view.field)) return [];
                const key = arrangement.widgetKey(c.choice?.source ?? sources.target(c.reference));
                return key ? [key] : [];
              }),
            )
          }
          close={() => showLibrary(false)}
          add={(choice) => {
            const card = arrangement.place(draft, choice, randomUUID());
            commit([...draft, card]);
            select(card.id);
            look(undefined);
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
          disabled={!stale && (!writable || !dirty || !!preview || trace.length > 0)}
        />
      </View>
      {scene?.kind === "sketch" && scene.readOnly ? (
        <Text style={{ color: theme.ink, textAlign: "center" }}>{words.drawingConflict}</Text>
      ) : file && scene && scene.kind !== "sketch" ? (
        <ActionPill label={words.drawingFailed} onPress={sketch.retry} />
      ) : null}
      <View
        style={{ flex: 1, overflow: "hidden" }}
        onLayout={({ nativeEvent: { layout: l } }) => {
          resize(l);
          look(undefined);
        }}
        onStartShouldSetResponder={() => !saving}
        onResponderGrant={start}
        onResponderMove={move}
        onResponderRelease={() => finish(true)}
        onResponderTerminate={() => finish(false)}
      >
        <View pointerEvents="none" style={StyleSheet.absoluteFill}>
          {ordered.map((c) => {
            const { Icon, name, ink } = info(c);
            const b = c.bounds,
              active = c === selected;
            const width = b.width * zoom,
              height = b.height * zoom;
            return (
              <View
                key={c.id}
                style={[
                  styles.card,
                  {
                    left: camera.x + b.x * zoom,
                    top: camera.y + b.y * zoom,
                    width,
                    height,
                    borderColor: active ? theme.ink : theme.outline,
                    borderWidth: active ? 2 : StyleSheet.hairlineWidth,
                    backgroundColor: widgetBackground(c.sticky, dark, theme),
                  },
                ]}
              >
                {Icon && width >= 26 && height >= 26 ? (
                  <Icon size={Math.min(24, height / 3)} color={ink} />
                ) : null}
                {width >= 52 && height >= 48 ? (
                  <Text numberOfLines={2} style={[styles.title, { color: theme.ink }]}>
                    {name}
                  </Text>
                ) : null}
              </View>
            );
          })}
          {marks.length || drawingMode ? (
            <Svg width="100%" height="100%">
              <G transform={`translate(${camera.x} ${camera.y}) scale(${zoom})`}>
                {marks.map((m) => {
                  const { x, y, width, height } = m.localBox;
                  const color =
                    m.strokeColor &&
                    /^#[a-f0-9]{6}$/i.test(m.strokeColor) &&
                    m.strokeColor !== "#203b39"
                      ? m.strokeColor
                      : theme.ink;
                  return (
                    <G
                      key={m.id}
                      rotation={((m.angle ?? 0) * 180) / Math.PI}
                      originX={x + width / 2}
                      originY={y + height / 2}
                      opacity={m.proposal ? 0.65 : 1}
                    >
                      {m.type === "text" ? (
                        m.text?.split("\n").map((line, i) => (
                          <Label key={i} x={x} y={y + 20 + i * 25} fill={color} fontSize={20}>
                            {line}
                          </Label>
                        ))
                      ) : (
                        <Path
                          d={inkPathData(m.type, m.localBox, m.points)}
                          stroke={color}
                          strokeWidth={3}
                          strokeDasharray={m.proposal || m.detached ? [6, 6] : undefined}
                          fill="none"
                        />
                      )}
                    </G>
                  );
                })}
                <G fill="none" stroke={theme.ink} strokeWidth={3} strokeLinecap="round">
                  {drawn}
                  {trace.length > 1 ? <Path d={arrangement.penPath(trace)} /> : null}
                </G>
              </G>
            </Svg>
          ) : null}
        </View>
      </View>
      <View
        style={[styles.bar, styles.tools, bar]}
        pointerEvents={preview || trace.length ? "none" : "auto"}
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
            select(undefined);
            setPen(drawingDraft || !pen);
          },
          retryDrawing || (!pen && (moved || stale || !canDraw)),
          pen,
        )}
        {action(Icons.ZoomOut, words.zoomOut, () => look(arrangement.magnify(camera, 0.7, center)))}
        {action(Icons.Maximize, words.fit, () => look(undefined))}
        {action(Icons.ZoomIn, words.zoomIn, () => look(arrangement.magnify(camera, 1.4, center)))}
        {action(
          Icons.Undo2,
          confirmWords.undo,
          () => {
            clear(notice);
            pending.current = null;
            if (drawingDraft) setStrokes((s) => s.slice(0, -1));
            else setHistory((h) => h.slice(0, -1));
          },
          retryDrawing || (!drawingDraft && (pen || history.length < 2)),
        )}
      </View>
      <View
        style={[styles.bar, { paddingHorizontal: 12 }]}
        pointerEvents={preview || trace.length ? "none" : "auto"}
      >
        {drawingMode ? (
          <Text style={[styles.name, { color: theme.ink }]}>{pen ? words.pen : words.pan}</Text>
        ) : (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={selected ? info(selected).name : words.select}
            disabled={!cards.length || saving}
            onPress={() => void pick()}
            style={[styles.bar, { flex: 1 }]}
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
            {action(Icons.Trash2, words.remove, () => commit(cards.filter((c) => c !== selected)))}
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
  card: {
    position: "absolute",
    borderRadius: 14,
    justifyContent: "center",
    alignItems: "center",
    overflow: "hidden",
    gap: 6,
  },
  name: { fontSize: 16, fontWeight: "600", flexShrink: 1 },
  title: { textAlign: "center", fontWeight: "600", fontSize: 14, paddingHorizontal: 4 },
});
