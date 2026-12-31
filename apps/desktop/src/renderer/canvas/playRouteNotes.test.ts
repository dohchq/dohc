import {
  CURRENT_READING,
  documentEditUpdate,
  markdownToYDoc,
  yDocToMarkdown,
} from "@dohc/ydoc-projection";
import { expect, it, vi } from "vitest";
import * as Y from "yjs";
import { wikilinkTargets } from "../editor/wikilinkTarget";
import { canvasContext } from "./canvasContext.testSupport";
import { comparePaths, pathChoices, takenSteps, type PlayPath } from "./canvasPlayPaths";
import { readTakeNotes } from "./canvasTakeNotes";
import { checkWalk, readPlayPaths, walkMarkdown } from "./playRouteNotes";
import { verifyStoryFiles } from "./prepareStory";
import type { StoryFile } from "./storyFiles";

vi.mock("./prepareStory", () => ({ verifyStoryFiles: vi.fn() }));
vi.mock(import("./canvasTakeNotes"), async (original) => ({
  ...(await original()),
  readTakeNotes: vi.fn(),
}));

function card(id: string, path: string): StoryFile {
  return {
    id,
    reference: id,
    source: { kind: "file", path },
    bounds: { x: 0, y: 0, width: 280, height: 220 },
    z: 1,
  };
}

const vans = card("Vans", "Bay/Vans.md");
const boats = card("Boats", "Bay/Boats.md");
const piano = card("shop", "Bay/Piano.md");
const market = card("market", "Bay/Fish Market.md");

function compare(
  stops: StoryFile[],
  first: string[],
  second: string[] = [],
  unplaced: string[] = [],
  notes: [StoryFile, StoryFile] = [vans, boats],
) {
  vi.mocked(verifyStoryFiles).mockResolvedValue({
    present: new Set([...unplaced, ...[...notes, ...stops].map((s) => s.source.path)]),
    folders: [],
    policy: () => ({ visibility: "visible", export: "included" }),
  });
  vi.mocked(readTakeNotes).mockResolvedValueOnce({
    direct: true,
    snapshots: notes.map(({ id, source }, i) => ({
      path: source.path,
      folder: "Bay",
      title: id,
      label: id,
      detail: undefined,
      moved: false,
      text: (i ? second : first).join("\n"),
    })),
  });
  return readPlayPaths(
    canvasContext({ folder: "Bay" }),
    notes,
    [...notes, ...stops],
    new AbortController().signal,
  );
}

it("joins links from the editor picker with relative Markdown links in either order", async () => {
  const light = card("light", "Island/Light #2.md");
  const stops = [
    piano,
    market,
    card("pier", "Bay/Photos/Pier A.jpg"),
    light,
    card("end", "Piano.md"),
  ];
  const pick = wikilinkTargets(stops.map((stop) => stop.source.path));
  const beacon = pick(boats.source.path, light.source.path);
  const encore = pick(boats.source.path, "Piano.md");
  const { first, second } = await compare(
    stops,
    [
      "- [[Piano|Shop]] → [[Fish Market]] — Take the van.",
      "- [[Fish Market]] -> [Loading **dock**](./Photos/Pier%20A.jpg)",
    ],
    [
      `- [Dock](Photos/Pier%20A.jpg) → [[${beacon}|Beacon]]`,
      `- [[${beacon}|Beacon]] → [[${encore}|Encore]]`,
    ],
  );
  expect(first).toEqual({
    edges: [
      { from: "shop", to: "market", label: "Vans · Take the van.", reason: "Take the van." },
      { from: "market", to: "pier", label: "Vans" },
    ],
    skipped: 0,
  });
  expect(second).toEqual({
    edges: [
      { from: "pier", to: "light", label: "Boats" },
      { from: "light", to: "end", label: "Boats" },
    ],
    skipped: 0,
  });
});

it("turns a chosen lantern repair into the first half of a shadow show", async () => {
  const bench = card("bench", "Bay/Bench.md");
  const spare = card("spare", "Attic/Lamp #2.md");
  const local = card("local", "Bay/Lamp #2.md");
  const glow = card("glow", "Bay/Glow.md");
  const screen = card("screen", "Bay/Screen.md");
  const stops = [bench, local, spare, glow, screen];
  const repair = card("Repair · day / night", "Bay/Repair.md");
  const power = card("Power", "Bay/Power.md");
  const { first, second } = await compare(
    stops,
    [
      "- [[Bench]] → [[Bay/Lamp %232|New]] — Wrong bulb.",
      "- [[Bench]] → [[Attic/Lamp %232.md|Old]] — Warm · 5 V / USB.",
    ],
    [
      "- [[Bench]] → [[Attic/Lamp %232.md|Old]] — Unplug first.",
      "- [[Attic/Lamp %232.md|Old]] → [[Glow]]",
      "- [[Bay/Lamp %232|New]] → [[Glow]] — Wrong socket.",
    ],
    [],
    [repair, power],
  );
  const { edges } = comparePaths(first.edges, second.edges)!;
  const path: PlayPath = {
    sources: [repair.id, power.id],
    from: bench.id,
    destination: glow.id,
    edges,
  };
  const trail = [bench.id, spare.id, glow.id];
  expect(takenSteps(path, [bench.id, glow.id])).toBeUndefined();
  expect(takenSteps(path, [bench.id, spare.id, bench.id, spare.id, glow.id])).toBeUndefined();
  const checked = await checkWalk(
    canvasContext({ folder: "Bay" }),
    { path, trail, cards: [repair, power, ...stops] },
    new AbortController().signal,
  );
  const kept = card("Lantern", "Bay/Lantern.md");
  const text = walkMarkdown(checked, kept.source.path);
  expect(text).toBe(
    "- [[Bench]] → [[Attic/Lamp %232.md|Lamp #2]] — Warm · 5 V / USB. / Unplug first.\n" +
      "- [[Attic/Lamp %232.md|Lamp #2]] → [[Glow]]\n",
  );

  // Edit the kept page in the normal document format before playing again.
  const doc = markdownToYDoc(text, CURRENT_READING);
  const update = documentEditUpdate(
    Y.encodeStateAsUpdate(doc),
    { find: "5 V", replacement: "five volts" },
    { keepBlocks: true },
  );
  Y.applyUpdate(doc, update!);
  const edited = yDocToMarkdown(doc);
  doc.destroy();
  const show = await compare(
    stops,
    [edited],
    ["- [[Glow]] → [[Screen]] — Hold up a paper bird."],
    [],
    [kept, card("Shadows", "Bay/Shadows.md")],
  );
  expect(show.first.skipped).toBe(0);
  expect(show.first.edges.map((step) => step.reason)).toEqual([
    "Warm · five volts / USB. / Unplug first.",
    undefined,
  ]);
  const next = comparePaths(show.first.edges, show.second.edges)!;
  expect(next.needsBoth(screen.id)).toBe(true);
  expect(next.together.get(screen.id)).toBe(3);
  const walked = [bench.id];
  for (const id of [spare.id, glow.id, screen.id]) {
    const exits = next.edges.filter((step) => step.from === walked.at(-1));
    const choices = pathChoices(next.edges, exits, screen.id, new Set(walked));
    expect(choices.map((step) => step.to)).toEqual([id]);
    walked.push(id);
  }
});

it.each([
  ["\\-18°C", "-18°C"],
  ["Try C\\+\\+ cable. Check the \\+\\+ terminal.", "Try C++ cable. Check the ++ terminal."],
  ["Ask ops\\@dock.example", "Ask ops@dock.example"],
  ["See https\\://status.example", "See https://status.example"],
  ["See www\\.dock.example", "See www.dock.example"],
  ["Use \\&#35; for hash.", "Use &#35; for hash."],
])("keeps literal directions through a second reading of %s", async (input, expected) => {
  const stops = [piano, market];
  const { first } = await compare(stops, ["- [[Piano]] → [[Fish Market]] " + input]);
  expect(first.edges[0]?.reason).toBe(expected);
  const path: PlayPath = {
    sources: [vans.id, boats.id],
    from: piano.id,
    destination: market.id,
    edges: first.edges,
  };
  const checked = await checkWalk(
    canvasContext({ folder: "Bay" }),
    { path, trail: [piano.id, market.id], cards: [vans, boats, ...stops] },
    new AbortController().signal,
  );
  const kept = card("kept", "Bay/Kept.md");
  const doc = markdownToYDoc(walkMarkdown(checked, kept.source.path), CURRENT_READING);
  const saved = yDocToMarkdown(doc);
  doc.destroy();
  const reread = await compare(stops, [saved], [], [], [kept, boats]);
  expect(reread.first.edges[0]?.reason).toBe(expected);
});

it("keeps delimiters in a filename and quoted link syntax in advice through a normal save", async () => {
  const lamp = card("lamp", "Store/100% [wax] #2.md");
  const longName = card("lamp", "Store/" + "#".repeat(165) + ".md");
  const sign = card("sign", "Bay/Sign.md");
  const stops = [piano, lamp, sign];
  const { first, second } = await compare(
    stops,
    [
      "---",
      "owner: Private",
      "---",
      "Private notes above the route.",
      "",
      "- [[Piano]] → [[Store/100%25 %5Bwax%5D %232.md|Lamp]] — Copy \\[\\[Sign\\]\\] on \\*paper\\*.",
    ],
    ["- [[Store/100%25 %5Bwax%5D %232.md|Lamp]] → [[Sign]] — Use 5% ink."],
    [longName.source.path],
  );
  expect(first.edges[0]?.reason).toBe("Copy [[Sign]] on *paper*.");
  const path: PlayPath = {
    sources: [vans.id, boats.id],
    from: piano.id,
    destination: sign.id,
    edges: [...first.edges, ...second.edges],
  };
  const checked = await checkWalk(
    canvasContext({ folder: "Bay" }),
    { path, trail: stops.map((stop) => stop.id), cards: [vans, boats, ...stops] },
    new AbortController().signal,
  );
  const kept = card("kept", "Bay/Kept.md");
  const text = walkMarkdown(checked, kept.source.path);
  expect(text).not.toMatch(/Private|owner|Vans|Boats|100% \[wax\]/);
  expect(text).toContain("[[Store/100%25 %5Bwax%5D %232.md]]");
  // A legal filename can expand past the engine's link limit when encoded.
  const tooLong = await checkWalk(
    canvasContext({ folder: "Bay" }),
    { path, trail: stops.map((stop) => stop.id), cards: [vans, boats, piano, longName, sign] },
    new AbortController().signal,
  );
  expect(() => walkMarkdown(tooLong, kept.source.path)).toThrow(/504.*500 UTF-16/);
  const doc = markdownToYDoc(text, CURRENT_READING);
  const saved = yDocToMarkdown(doc);
  doc.destroy();
  const reread = await compare(stops, [saved], [], [], [kept, boats]);
  expect(reread.first.skipped).toBe(0);
  expect(reread.first.edges.map(({ from, to, reason }) => [from, to, reason])).toEqual([
    ["shop", "lamp", "Copy [[Sign]] on *paper*."],
    ["lamp", "sign", "Use 5% ink."],
  ]);
});

it("preserves a minus sign when a route starts with a temperature", async () => {
  const { first, second } = await compare(
    [piano, market],
    ["- [[Piano]] → [[Fish Market]] -18°C"],
    ["- [[Fish Market]] → [[Piano]] - Return the van."],
  );
  expect(first.edges[0]?.label).toBe("Vans · -18°C");
  expect(second.edges[0]?.label).toBe("Boats · Return the van.");
});

it("does not guess from captions, distant namesakes or repeated cards", async () => {
  const { first, linked } = await compare(
    [
      piano,
      market,
      card("again", market.source.path),
      card("yard", "Bay/Shipyard.md"),
      card("away", "Archive/Ferry.md"),
      card("photo", "Bay/Boats.png"),
      card("sign", "Bay/Marina.png"),
    ],
    [
      "- [[Piano]] → [[Missing|Shipyard]]",
      "- [[Piano]] → [[Ferry]]",
      "- [[Piano]] → [[Fish Market]]",
      "- [[Piano]] → [[Boats]]",
      "- [[Piano]] → [[Marina]]",
      "- [[Piano]] → [[https://example.org/Ferry.md|Ferry]]",
      "- [[Piano]] → [[Piano]]",
    ],
  );
  expect(first).toEqual({ edges: [], skipped: 7 });
  expect(linked).toEqual([]);
});

it("does not substitute a placed namesake for the unplaced editor target", async () => {
  const { first } = await compare(
    [piano, card("other", "Bay/Pier.markdown")],
    ["- [[Piano]] → [[Pier]]"],
    [],
    ["Bay/Pier.md"],
  );
  expect(first).toEqual({ edges: [], skipped: 1 });
});

it("counts incomplete steps once per bullet and ignores code, nesting and prose", async () => {
  const { first } = await compare(
    [piano, market],
    [
      "~~~",
      "- [[Piano]] → [[Fish Market]]",
      "~~~",
      "",
      "- A reminder about [[Piano]]",
      "  - [[Piano]] → [[Fish Market]]",
      "- `[[Piano]] → [[Fish Market]]`",
      "- [[Piano]] → Fish Market",
      "- Piano -> [[Fish Market]]",
      "- [[Piano]] → [[Fish Market]] → [[Piano]]",
    ],
  );
  expect(first).toEqual({ edges: [], skipped: 3 });
});
