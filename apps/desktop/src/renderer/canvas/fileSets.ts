import { widgetSize } from "@dohc/workspace-contracts/canvas";
import { fileKindForPath, type FileDisplayKind } from "@dohc/workspace-contracts/kinds";
import { basenameOf, dirnameOf } from "../path";
import { enclosingBounds } from "./stageGeometry";
import type { Bounds } from "./types";
import type { Layout } from "../../canvasLayout";

// Only display names are matched. Keep every spelling, version and full path as a separate file.
function subject(path: string) {
  const name = basenameOf(path);
  const dot = name.lastIndexOf(".");
  const stem = (dot > 0 ? name.slice(0, dot) : name).normalize("NFC").trim();
  const words = stem.replace(/[\s._-]+/gu, " ").trim();
  return words.replace(/(?: (?:v\d+|rev\d+|draft|final|copy|\(\d+\)))+$/i, "") || stem;
}

const types = new Map<FileDisplayKind, string>([
  ["markdown", "Note"],
  ["text", "Text"],
  ["csv", "CSV"],
  ["drawing", "Sketch"],
  ["image", "Picture"],
  ["audio", "Audio"],
  ["pdf", "PDF"],
]);

export function column(path: string) {
  return types.get(fileKindForPath(path).displayKind) ?? "Other";
}

type Row = { label: string; paths: string[]; missing: string[] };
export type FileSets = {
  by: "name" | "folder";
  columns: string[];
  sizes: Map<string, ReturnType<typeof widgetSize>>;
  rows: Row[];
  sets: number;
  gaps: number;
};

const order = new Intl.Collator("en", { numeric: true });
// The collator treats some distinct paths (e.g. 01 and 1) as equal.
const compare = (a: string, b: string) => order.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);
const kindsInOrder = [...types.values(), "Other"];

// Score independent matches, so a hundred shots in one folder don't outweigh three pairs.
// A single mixed folder tells us nothing about which files go together.
export function fileSets(paths: readonly string[]): FileSets | null {
  const files = paths.map((path) => ({ path, type: column(path), name: subject(path) }));
  if (new Set(files.map((f) => f.type)).size < 2) return null;
  // Undo appends a card. Keep labels, versions and loose groups independent of insertion order.
  files.sort(
    (a, b) =>
      kindsInOrder.indexOf(a.type) - kindsInOrder.indexOf(b.type) || compare(a.path, b.path),
  );
  const groups = (by: "name" | "folder") => {
    const matched = [];
    const singles = [];
    let score = 0;
    const key = (file: (typeof files)[number]) => {
      if (file.type === "Other") return "";
      return by === "folder" ? dirnameOf(file.path) : file.name.toLowerCase();
    };
    for (const [value, group] of Map.groupBy(files, key)) {
      const kinds = new Set(group.map((f) => f.type));
      if (!value) continue;
      const row = { label: by === "folder" ? value : group[0]!.name, group, kinds };
      if (kinds.size < 2) {
        singles.push(row);
        continue;
      }
      score += kinds.size - 1;
      matched.push(row);
    }
    return { by, matched, score, singles };
  };
  const names = groups("name");
  const folders = groups("folder");
  const { by, matched, singles } =
    folders.matched.length > 1 && folders.score > names.score ? folders : names;
  if (!matched.length) return null;
  // A dropped folder can sit under canvas-<id>/. Show only the part that distinguishes rows.
  if (by === "folder") {
    let root = dirnameOf(matched[0]!.label);
    for (const { label } of matched) {
      while (root && !label.startsWith(root + "/")) root = dirnameOf(root);
    }
    if (root) for (const row of matched) row.label = row.label.slice(root.length + 1);
  }
  const sizes = new Map<string, ReturnType<typeof widgetSize>>();
  for (const { group } of matched) {
    for (const { type, path } of group) {
      if (!sizes.has(type)) sizes.set(type, widgetSize({ kind: "file", path }));
    }
  }
  const columns = kindsInOrder.filter((type) => sizes.has(type));
  // A series of matching pairs can have an unpaired file. Only infer that pattern
  // inside the same source folders while pairs predominate.
  if (by === "name" && columns.length === 2 && matched.length >= 2) {
    const origin = (file: (typeof files)[number]) => file.type + "/" + dirnameOf(file.path);
    const evidence = new Map<string, number>();
    for (const { group } of matched) {
      for (const key of new Set(group.map(origin))) evidence.set(key, (evidence.get(key) ?? 0) + 1);
    }
    const orphans = singles.filter(({ group }) =>
      group.every((file) => (evidence.get(origin(file)) ?? 0) >= 2),
    );
    if (orphans.length < matched.length) {
      for (const row of orphans) matched.push(row);
    }
  }
  const sets = matched.length;
  // Only flag a space if at least two other sets and a majority have that kind.
  const usual = columns.filter((type) => {
    const count = matched.filter(({ kinds }) => kinds.has(type)).length;
    return count >= 2 && count > sets / 2;
  });
  const loose = new Set(files);
  let gaps = 0;
  const rows: Row[] = [];
  for (const { label, group, kinds } of matched.sort((a, b) => compare(a.label, b.label))) {
    const missing = usual.filter((type) => !kinds.has(type));
    gaps += missing.length;
    for (const file of group) loose.delete(file);
    rows.push({ label, paths: group.map((f) => f.path), missing });
  }
  for (const [type, group] of Map.groupBy(loose, (f) => f.type)) {
    rows.push({ label: type, paths: group.map((f) => f.path), missing: [] });
  }
  return { by, columns, sizes, rows, sets, gaps };
}

// Keep the evidence for whole rows picked in Gaps only. An extra widget may fill
// a named gap. For any other mix, infer a fresh arrangement from the canvas.
export function pickedSets(sets: FileSets, paths: readonly string[]): FileSets | undefined {
  const remaining = new Set(paths);
  const rows = sets.rows.slice(0, sets.sets).filter((row) => {
    if (!row.paths.every((path) => remaining.has(path))) return false;
    for (const path of row.paths) remaining.delete(path);
    return true;
  });
  if (!rows.length) return;
  if (remaining.size) {
    if (sets.by !== "name") return;
    const names = new Map(rows.map((row, i) => [row.label.toLowerCase(), i]));
    for (const path of remaining) {
      const i = names.get(subject(path).toLowerCase());
      const type = column(path);
      if (i === undefined || !rows[i]!.missing.includes(type)) return;
      const row = rows[i]!;
      rows[i] = {
        ...row,
        paths: [...row.paths, path],
        missing: row.missing.filter((kind) => kind !== type),
      };
    }
  }
  const used = new Set(rows.flatMap((row) => [...row.paths.map(column), ...row.missing]));
  const columns = sets.columns.filter((type) => used.has(type));
  const gaps = rows.reduce((n, row) => n + row.missing.length, 0);
  return { ...sets, columns, rows, sets: rows.length, gaps };
}

// Compare only gaps on whole selected rows. A new search can fill an earlier
// gap and show a different one on a row the person never picked.
export function gapSelection(
  paths: readonly string[],
  saved?: FileSets,
  visible?: FileSets | null,
) {
  const previous = saved && pickedSets(saved, paths);
  if (visible?.gaps && visible !== saved) {
    const current = pickedSets(visible, paths);
    if (!previous?.gaps || (current && current.gaps > previous.gaps))
      return { evidence: visible, selection: current };
  }
  return { evidence: saved, selection: previous };
}

export function toggleFiles(picked: string[], group: string[]) {
  const chosen = new Set(picked);
  if (group.every((path) => chosen.has(path))) {
    for (const path of group) chosen.delete(path);
  } else {
    for (const path of group) chosen.add(path);
  }
  return [...chosen];
}

type SetWidget = { id: string; path: string; bounds: Bounds };

export type LineUp = FileSets & {
  places: Map<string, Bounds>;
  frames: Bounds[];
  byPath: Map<string, Bounds>;
  holes: Map<number, Map<string, Bounds>>;
};

// Keep the last eight arrangements in this canvas session, newest first.
export function rememberLineUp(plan: LineUp, history: readonly LineUp[] = []) {
  return [plan, ...history.slice(0, 7)];
}

export function aligned(files: readonly Pick<SetWidget, "id" | "bounds">[], plan: LineUp) {
  return files.every(({ id, bounds }) => {
    const next = plan.places.get(id)!;
    return bounds.x === next.x && bounds.y === next.y;
  });
}

// Neither the first version nor the row number is stable across a removal.
export function rowKey(plan: FileSets, index: number) {
  const row = plan.rows[index]!;
  if (index >= plan.sets) return "loose/" + row.label;
  return plan.by === "folder"
    ? "folder/" + dirnameOf(row.paths[0]!)
    : "name/" + row.label.toLowerCase();
}

// Keep the original slots, loose files and panel breaks across fills, removals
// and Undo. A file that doesn't fit any of these slots needs a fresh offer.
function resumeLineUp(widgets: Map<string, SetWidget>, plan: LineUp): LineUp | undefined {
  const additions = Map.groupBy(
    [...widgets.keys()].filter((path) => !plan.byPath.has(path)),
    (path) => subject(path).toLowerCase(),
  );
  const rows: Row[] = [];
  const frames: Bounds[] = [];
  const holes = new Map<number, Map<string, Bounds>>();
  const places = new Map<string, Bounds>();
  const byPath = new Map<string, Bounds>();
  function place(widget: SetWidget, slot: Bounds, minimum?: Pick<Bounds, "width" | "height">) {
    const { id, path, bounds } = widget;
    if (
      bounds.width > Math.max(slot.width, minimum?.width ?? 0) ||
      bounds.height > Math.max(slot.height, minimum?.height ?? 0)
    )
      return false;
    const target = { ...bounds, x: slot.x, y: slot.y };
    byPath.set(path, target);
    places.set(id, target);
    return true;
  }
  let sets = 0;
  let gaps = 0;
  for (const [index, row] of plan.rows.entries()) {
    const matched = index < plan.sets;
    const paths: string[] = [];
    const slots = new Map<string, Bounds>();
    const cells = matched ? Map.groupBy(row.paths, column) : new Map([["", row.paths]]);
    const extra =
      matched && plan.by === "name" ? additions.get(row.label.toLowerCase()) : undefined;
    const fills = extra && new Map(extra.map((path) => [column(path), path]));
    for (const type of matched ? plan.columns : [""]) {
      const members = cells.get(type) ?? [];
      const size = plan.sizes.get(type);
      const cellStart = paths.length;
      for (const path of members) {
        const widget = widgets.get(path);
        if (!widget) continue;
        // A compact single file can return at its full size. Stacked versions
        // must each fit their own rectangle.
        if (!place(widget, plan.byPath.get(path)!, members.length === 1 ? size : undefined)) return;
        paths.push(path);
      }
      if (!size || paths.length !== cellStart) continue;
      let slot = plan.holes.get(index)?.get(type);
      if (members.length) {
        const { x, y } = plan.byPath.get(members[0]!)!;
        slot = { x, y, ...size };
      }
      if (!slot) continue;
      const path = fills?.get(type);
      if (path) {
        if (!place(widgets.get(path)!, slot)) return;
        paths.push(path);
      } else slots.set(type, slot);
    }
    if (!paths.length) continue;
    if (matched) sets++;
    if (slots.size) holes.set(rows.length, slots);
    gaps += slots.size;
    rows.push({ label: row.label, paths, missing: [...slots.keys()] });
    frames.push(plan.frames[index]!);
  }
  // Includes duplicate versions competing for a slot and unrelated additions.
  if (!sets || places.size !== widgets.size) return;
  return { ...plan, rows, sets, gaps, frames, holes, places, byPath };
}

// Stable world coordinates let a canvas recognise the arrangement after a restart.
// Leave a column open when a counterpart isn't here. Wrap long runs and keep
// unrelated files below the sets. Never resize or change the stacking order.
export function lineUp(
  files: readonly SetWidget[],
  picked?: FileSets,
  history: readonly LineUp[] = [],
) {
  const widgets = new Map(files.map((file) => [file.path, file]));
  if (widgets.size !== files.length) return null;
  // Undo restores positions, including those of a prior arrangement. Only
  // the newest plan may suggest moving cards back into its slots.
  let offer: LineUp | undefined;
  for (const [index, plan] of history.entries()) {
    const resumed = resumeLineUp(widgets, plan);
    if (!resumed) continue;
    if (aligned(files, resumed)) return resumed;
    if (index === 0) offer = resumed;
  }
  if (offer) return offer;
  const paths = files.map((file) => file.path);
  const sets = (picked && pickedSets(picked, paths)) ?? fileSets(paths);
  if (!sets) return null;
  const gutter = 24;
  // A single widget can be clipped to the viewport or shortened in a batch.
  // Use the same minimum footprint for a cell and its gap, including at panel breaks.
  const widths = new Map<string, number>(
    sets.columns.map((type) => [type, sets.sizes.get(type)!.width]),
  );
  let area = 0;
  const rows = sets.rows.map(({ paths, missing }, index) => {
    const matched = index < sets.sets;
    for (const type of missing) {
      const size = sets.sizes.get(type)!;
      area += size.width * size.height;
    }
    const cells = matched ? Map.groupBy(paths, column) : new Map([["", paths]]);
    for (const [type, members] of cells) {
      const size = sets.sizes.get(type);
      let width = 0;
      for (const path of members) {
        const bounds = widgets.get(path)!.bounds;
        area += Math.max(bounds.width * bounds.height, size ? size.width * size.height : 0);
        width = Math.max(width, bounds.width);
      }
      if (!matched) continue;
      // A pair stacks. A whole edit history gets its own grid within the column.
      const across = Math.ceil(Math.sqrt(members.length / 2));
      const span = (width + gutter) * across - gutter;
      widths.set(type, Math.max(widths.get(type) ?? 0, span));
    }
    return cells;
  });
  const places = new Map<string, Bounds>();
  const frames: Bounds[] = [];
  const byPath = new Map<string, Bounds>();
  const holes = new Map<number, Map<string, Bounds>>();
  // Break long contact sheets into panels so Fit doesn't yield one thin vertical strip.
  const panelHeight = Math.max(2400, Math.sqrt(area) * 1.5);
  const panelWidth = [...widths.values()].reduce((sum, width) => sum + width + gutter, 0);
  let panel = 0;
  let floor = 0;
  let y = 0;
  for (const [index, cells] of rows.entries()) {
    const matched = index < sets.sets;
    const bounds: Bounds[] = [];
    if (index === sets.sets) {
      panel = 0;
      y = floor;
    } else if (matched && y >= panelHeight) {
      panel += panelWidth + gutter * 3;
      y = 0;
    }
    let x = panel;
    const missing = new Map<string, Bounds>();
    for (const kind of matched ? sets.columns : [""]) {
      const members = cells.get(kind);
      if (matched && (members || sets.rows[index]!.missing.includes(kind))) {
        const slot = { x, y, ...sets.sizes.get(kind)! };
        if (!members) missing.set(kind, slot);
        bounds.push(slot);
      }
      const width = widths.get(kind) ?? panelHeight;
      let top = y;
      let left = x;
      let bottom = y;
      for (const path of members ?? []) {
        const widget = widgets.get(path)!;
        if (left > x && left + widget.bounds.width > x + width) {
          left = x;
          top = bottom;
        }
        const next = { ...widget.bounds, x: left, y: top };
        places.set(widget.id, next);
        byPath.set(path, next);
        bounds.push(next);
        left += next.width + gutter;
        bottom = Math.max(bottom, top + next.height + gutter);
      }
      x += width + gutter;
    }
    if (missing.size) holes.set(index, missing);
    const frame = enclosingBounds(bounds);
    frames.push(frame);
    y += frame.height + gutter * 3;
    floor = Math.max(floor, y);
  }
  return { ...sets, places, frames, byPath, holes };
}

// Check the exact layout behind the offer. A newer move, relink, addition or removal wins.
export function applyLineUp(now: Layout, offered: Layout, plan: LineUp): Layout {
  if (now.cards !== offered.cards || now.cards.length !== plan.places.size) return now;
  let moved = false;
  const cards = now.cards.map((card) => {
    const bounds = plan.places.get(card.id);
    if (!bounds || (card.bounds.x === bounds.x && card.bounds.y === bounds.y)) return card;
    moved = true;
    return { ...card, bounds };
  });
  return moved ? { ...now, cards } : now;
}

export function rowFrame(plan: LineUp, index: number, type: string) {
  const row = plan.rows[index]!;
  const focus = type ? row.paths.filter((path) => column(path) === type) : [];
  return focus.length
    ? enclosingBounds(focus.map((path) => plan.byPath.get(path)!))
    : plan.frames[index]!;
}

// Suggest one unambiguous path already available to Start with files. Never pick a
// winner between named versions, or search outside the supplied listing.
export function gapCandidate(plan: LineUp, index: number, paths: Iterable<string>, follow = "") {
  const holes = plan.holes.get(index);
  if (plan.by !== "name" || !holes) return;
  const label = plan.rows[index]!.label.toLowerCase();
  const found = new Map<string, string | null>();
  for (const path of paths) {
    const type = column(path);
    if (!holes.has(type) || plan.byPath.has(path) || subject(path).toLowerCase() !== label)
      continue;
    found.set(type, found.has(type) ? null : path);
  }
  for (const type of [follow, ...holes.keys()]) {
    const path = found.get(type);
    if (!path) continue;
    const { x, y } = holes.get(type)!;
    return { path, at: { x, y } };
  }
}
