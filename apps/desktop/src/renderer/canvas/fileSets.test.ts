import { widgetSize } from "@dohc/workspace-contracts/canvas";
import assert from "node:assert/strict";
import { it } from "vitest";
import type { Layout } from "../../canvasLayout";
import {
  applyLineUp,
  fileSets,
  gapCandidate,
  gapSelection,
  lineUp,
  pickedSets,
  rememberLineUp,
  rowFrame,
  rowKey,
  toggleFiles,
} from "./fileSets";
import { freeSpace } from "./stageGeometry";

const widget = (path: string, i: number) => ({
  path,
  id: "file-" + i,
  bounds: { x: i * 26, y: i * 50, width: 300 + (i % 7) * 28, height: 240 + (i % 5) * 67 },
});

it("has no offer for one file, and keeps unrelated items out of a tiny pair", () => {
  assert.equal(fileSets(["Notes/Jetty.md"]), null);
  assert.equal(fileSets(["Notes/Jetty.md", "pictures/Beach.jpg"]), null);
  const pair = ["Notes/Jetty.md", "Proofs/JETTY_v2.pdf"];
  const loose = "harbour/Jetty 2.jpg";
  const plan = fileSets([pair[1]!, loose, pair[0]!])!;
  assert.equal(plan.sets, 1);
  assert.equal(plan.gaps, 0);
  assert.deepEqual(plan.rows[0]!.paths, pair);
  assert.deepEqual(plan.rows[1]!.paths, [loose]);
  assert.deepEqual(toggleFiles([loose, pair[0]!], pair), [loose, ...pair]);
  assert.deepEqual(toggleFiles([loose, ...pair], pair), [loose]);
});

it("fills first, middle and panel-edge gaps through normal placement without moving any rows", () => {
  function fill(count: number, index: number, compact = false, missingNote = false) {
    const all = Array.from({ length: count }, (_, i) => [
      "Notes/Stop " + i + ".md",
      "Prints/Stop " + i + ".pdf",
    ]).flat();
    const path = all[index * 2 + (missingNote ? 0 : 1)]!;
    const files = all
      .filter((name) => name !== path)
      .map((path) => ({
        id: path,
        path,
        bounds: {
          x: 0,
          y: 0,
          ...(compact ? { width: 280, height: 360 } : widgetSize({ kind: "file", path })),
        },
      }));
    const plan = lineUp(files)!;
    const { at } = gapCandidate(plan, index, all)!;
    const size = widgetSize({ kind: "file", path });
    const placed = [...plan.places.values()].map((bounds) => ({ bounds }));
    const bounds = freeSpace(placed, { ...at, ...size }, at, size, at);
    assert.deepEqual(bounds, { ...at, ...size });
    const full = lineUp([...files, { id: path, path, bounds }])!;
    assert.deepEqual(full.places, new Map([...plan.places, [path, bounds]]));
    assert.deepEqual(rowFrame(plan, index, ""), rowFrame(full, index, ""));
  }
  fill(3, 0);
  fill(3, 1);
  fill(3, 1, true);
  fill(3, 1, true, true);
  // The last card changes the panel break from five rows to six if its area wasn't reserved.
  fill(11, 10);
});

it("keeps the arranged rows when a fill would favour folders or recruit a loose PDF", () => {
  const notes = ["Notes/A.md", "Notes/B.md", "Notes/C.md"];
  for (const paths of [
    [
      "Trip/A.md",
      "Trip/A.pdf",
      "Trip/B.md",
      "Trip/B.pdf",
      "Trip/C.md",
      "Trip/map.png",
      "Trip/budget.csv",
      "Exports/cover.png",
    ],
    [...notes, "Notes/D.md", "Prints/A.pdf", "Prints/B.pdf", "Exports/D.pdf", "Exports/Bill.pdf"],
    [...notes, "Prints/A.pdf", "Exports/B.pdf", "Exports/D.pdf"],
  ]) {
    const files = paths.map(widget);
    const plan = lineUp(files)!;
    const index = plan.rows.findIndex((row) => row.label === "C");
    const { path, at } = gapCandidate(plan, index, ["Exports/C.pdf"])!;
    const bounds = { ...at, ...widgetSize({ kind: "file", path }) };
    const added = { id: path, path, bounds };
    const placed = files.map((file) => ({ ...file, bounds: plan.places.get(file.id)! }));
    const full = lineUp([...placed, added], undefined, [plan])!;
    assert.equal(full.by, "name");
    assert.equal(full.sets, plan.sets);
    assert.equal(full.gaps, 0);
    assert.deepEqual(full.rows.slice(full.sets), plan.rows.slice(plan.sets));
    assert.deepEqual(full.places, new Map([...plan.places, [path, bounds]]));
    assert.deepEqual(full.frames, plan.frames);
    assert.deepEqual(lineUp(placed, undefined, [plan])!.holes, plan.holes);

    // A PDF shortened at Start can come back at full size after Remove and Place.
    const pdf = placed.find((file) => file.path.endsWith("A.pdf"))!;
    const remaining = [...placed.filter((file) => file !== pdf), added];
    const partial = lineUp(remaining, undefined, [plan])!;
    const replace = gapCandidate(partial, 0, paths)!;
    const restored = {
      ...pdf,
      id: "replacement",
      bounds: { ...replace.at, ...widgetSize({ kind: "file", path: pdf.path }) },
    };
    const back = lineUp([...remaining, restored], undefined, [plan])!;
    assert.equal(back.by, plan.by);
    assert.deepEqual(back.frames, plan.frames);

    // A new, unrelated file must still participate in a fresh offer.
    const more = [...placed, added, widget("New.md", 99)];
    assert.deepEqual(lineUp(more, undefined, [plan]), lineUp(more));
  }
});

it("restores the named gap when Undo returns from a second line-up by folder", () => {
  const files = [
    "Cases/Trip/Beach.md",
    "Cases/Trip/Beach.svg",
    "Cases/Trip/Jetty.md",
    "Cases/Trip/Market.md",
    "Cases/Trip/Market.svg",
    "Cases/Trip/map.txt",
    "Cases/Trip/budget.csv",
    "Cases/Exports/cover.txt",
  ].map(widget);
  const named = lineUp(files)!;
  const first = rememberLineUp(named);
  const aligned = files.map((file) => ({ ...file, bounds: named.places.get(file.id)! }));
  const { path, at } = gapCandidate(named, 1, ["Cases/Exports/Jetty.svg"])!;
  const bounds = { ...at, ...widgetSize({ kind: "file", path }) };
  const filled = [...aligned, { id: path, path, bounds }];
  const more = [...filled, widget("Cases/New.md", 99)];
  const folders = lineUp(more, undefined, first)!;
  assert.equal(folders.by, "folder");
  const history = rememberLineUp(folders, first);

  // Undo Line up, Add, Place. The filled state also needs its original slots.
  assert.equal(lineUp(more, undefined, history)!.by, "folder");
  assert.deepEqual(lineUp(filled, undefined, history)!.frames, named.frames);
  const restored = lineUp(aligned.toReversed(), undefined, history)!;
  assert.equal(restored.by, "name");
  assert.deepEqual(restored.places, named.places);
  assert.deepEqual(restored.rows, named.rows);
  assert.deepEqual(gapCandidate(restored, 1, [path]), { path, at });

  // Undo the first Line up too. None of the cards are arranged now.
  const offer = lineUp(files.toReversed(), undefined, history)!;
  assert.equal(offer.by, "name");
  assert.deepEqual(offer.rows, named.rows);
  assert.deepEqual(offer.places, named.places);
  assert.deepEqual(gapCandidate(offer, 1, [path]), { path, at });

  // Removing two cards at the newer positions should keep the folder layout.
  const remaining = aligned.map((file) => ({ ...file, bounds: folders.places.get(file.id)! }));
  assert.equal(lineUp(remaining, undefined, history)!.by, "folder");
  // A manual move with the same paths is still a move in the newer layout.
  const moved = [...remaining];
  moved[0] = { ...moved[0]!, bounds: { ...moved[0]!.bounds, x: -80 } };
  assert.equal(lineUp(moved, undefined, history)!.by, "folder");
});

it("offers the original positions after undoing an inserted row in the same grouping", () => {
  const files = ["A.md", "A.pdf", "C.md", "C.pdf"].map(widget);
  const original = lineUp(files)!;
  const placed = files.map((file) => ({ ...file, bounds: original.places.get(file.id)! }));
  const more = [...placed, widget("B.md", 4), widget("B.pdf", 5)];
  const second = lineUp(more, undefined, [original])!;
  const history = rememberLineUp(second, [original]);
  assert.notDeepEqual(second.byPath.get("C.md"), original.byPath.get("C.md"));
  assert.deepEqual(lineUp(files, undefined, history)!.places, original.places);
  assert.deepEqual(lineUp(more, undefined, history)!.places, second.places);
});

it("keeps the current row and its slot when the first file goes, until the whole row goes", () => {
  const files = ["A", "B", "C", "D"].flatMap((name) => ["N/" + name + ".md", name + ".pdf"]);
  const plan = lineUp(files.map(widget))!;
  const key = rowKey(plan, 3);
  const kept = files
    .map(widget)
    .filter((file) => file.path !== "N/D.md")
    .map((file) => ({ ...file, bounds: plan.places.get(file.id)! }));
  const partial = lineUp(kept, undefined, [plan])!;
  assert.equal(rowKey(partial, 3), key);
  assert.deepEqual(partial.rows[3]!.missing, ["Note"]);
  assert.equal(gapCandidate(partial, 3, files)?.path, "N/D.md");
  for (const { id, bounds } of kept) assert.deepEqual(partial.places.get(id), bounds);
  const gone = lineUp(
    kept.filter((file) => file.path !== "D.pdf"),
    undefined,
    [plan],
  )!;
  assert.ok(!gone.rows.some((_, index) => rowKey(gone, index) === key));
});

it("keeps a visible gap for a single file and across picks in another search", () => {
  const jetty = "Trip/Notes/Jetty.md";
  const poster = "Posters/Jetty.svg";
  const trip = [
    jetty,
    "Trip/Notes/Beach.md",
    "Trip/Beach.svg",
    "Trip/Notes/Market.md",
    "Trip/Market.svg",
  ];
  const filtered = fileSets(trip)!;
  const single = gapSelection([jetty], undefined, filtered);
  const alone = lineUp([widget(jetty, 0)], single.selection)!;
  assert.equal(gapCandidate(alone, 0, [poster])?.path, poster);

  const cliff = "Trip/Notes/Cliff.md";
  const cleared = fileSets([...trip, cliff, poster])!;
  assert.equal(cleared.gaps, 1);
  const beach = cleared.rows.find((row) => row.label === "Beach")!;
  const paths = toggleFiles([jetty], beach.paths);
  const both = gapSelection(paths, single.evidence, cleared);
  const plan = lineUp(paths.map(widget), gapSelection(paths, both.evidence, cleared).selection)!;
  assert.equal(plan.sets, 2);
  assert.equal(plan.gaps, 1);
  assert.equal(gapCandidate(plan, 1, [poster])?.path, poster);
  assert.equal(gapSelection([cliff], both.evidence, cleared).selection?.rows[0]!.label, "Cliff");

  // Neither result alone can explain two selected notes and their missing pictures.
  const gaps = gapSelection([jetty, cliff], single.evidence, cleared);
  const pair = lineUp([jetty, cliff].map(widget), gaps.selection)!;
  assert.equal(pair.gaps, 2);
  assert.equal(gapCandidate(pair, 0, ["Posters/Cliff.svg"])?.path, "Posters/Cliff.svg");
  assert.equal(gapCandidate(pair, 1, [poster])?.path, poster);
  assert.deepEqual(gapSelection([jetty], gaps.evidence, cleared).selection, single.selection);
  assert.equal(gapSelection([...paths, cliff], both.evidence, cleared).selection?.gaps, 2);

  // Pick the now-complete Jetty row. Switching to Files keeps it complete,
  // and removing just the poster brings back the original gap.
  const full = [jetty, cliff, poster];
  const complete = gapSelection(full, gaps.evidence, cleared);
  const switched = gapSelection(full, complete.evidence);
  assert.equal(switched.selection?.gaps, 1);
  assert.deepEqual(switched.selection?.rows[1]!.paths, [jetty, poster]);
  assert.deepEqual(gapSelection([jetty, cliff], switched.evidence).selection, gaps.selection);
  const partial = gapSelection([poster, cliff], switched.evidence).selection!;
  assert.equal(partial.sets, 1);
  assert.deepEqual(partial.rows[1]!.paths, [poster]);
});

it("keeps opposite gaps from different searches through Start and Place", () => {
  const jetty = "Trip/Notes/Jetty.md";
  const cliff = "Exports/Cliff.svg";
  const poster = "Exports/Jetty.svg";
  const note = "Trip/Notes/Cliff.md";
  const trip = [
    jetty,
    "Trip/Notes/Beach.md",
    "Trip/Posters/Beach.svg",
    "Trip/Notes/Market.md",
    "Trip/Posters/Market.svg",
  ];
  const filtered = fileSets(trip)!;
  const cleared = fileSets([...trip, poster, "Exports/Dock.md", "Exports/Dock.svg", cliff])!;
  const first = gapSelection([jetty], undefined, filtered);
  const paths = [jetty, cliff];
  const both = gapSelection(paths, first.evidence, cleared);
  const start = gapSelection(paths, both.evidence, cleared);
  const plan = lineUp(paths.map(widget), start.selection)!;
  assert.equal(plan.gaps, 2);
  assert.deepEqual(plan.rows, [
    { label: "Cliff", paths: [cliff], missing: ["Note"] },
    { label: "Jetty", paths: [jetty], missing: ["Picture"] },
  ]);
  const files = paths.map(widget).map((file) => ({ ...file, bounds: plan.places.get(file.id)! }));
  for (const [index, target] of [note, poster].entries()) {
    const { path, at } = gapCandidate(plan, index, [note, poster])!;
    assert.equal(path, target);
    files.push({ id: path, path, bounds: { ...at, ...widgetSize({ kind: "file", path }) } });
    const filled = lineUp(files, start.selection, [plan])!;
    assert.equal(filled.gaps, 1 - index);
    assert.deepEqual(filled.frames, plan.frames);
  }
});

it("fills a chosen gap with its one manually picked counterpart in either search order", () => {
  const jetty = "Trip/Notes/Jetty.md";
  const poster = "Exports/Jetty.svg";
  const other = "Print/Jetty final.jpg";
  const trip = fileSets([
    "Trip/Notes/Beach.md",
    "Trip/Notes/Market.md",
    jetty,
    "Trip/Posters/Beach.svg",
    "Trip/Posters/Market.svg",
  ])!;
  const first = gapSelection([jetty], undefined, trip);
  for (const paths of [
    [jetty, poster],
    [poster, jetty],
  ]) {
    const picked =
      paths[0] === jetty
        ? gapSelection(paths, first.evidence, null)
        : gapSelection(paths, undefined, trip);
    const start = gapSelection(paths, picked.evidence);
    assert.deepEqual(start.selection?.rows, [
      { label: "Jetty", paths: [jetty, poster], missing: [] },
    ]);
    assert.equal(start.selection?.gaps, 0);
    assert.deepEqual(gapSelection([jetty], start.evidence).selection, first.selection);
    const ambiguous = gapSelection([...paths, other], start.evidence);
    assert.equal(ambiguous.selection?.gaps, 1);
    assert.deepEqual(ambiguous.selection?.rows[1]?.paths, [poster, other]);
    assert.deepEqual(gapSelection(paths, ambiguous.evidence).selection, start.selection);
  }
});

it("carries only chosen rows between disjoint searches and leaves partial picks loose", () => {
  const east = fileSets(["East/A.md", "East/B.md", "East/B.pdf", "East/C.md", "East/C.pdf"])!;
  const west = fileSets(
    ["D", "E", "F"].flatMap((name) => [
      "West/" + name + ".md",
      "West/" + name + ".wav",
      ...(name === "D" ? [] : ["West/" + name + ".svg", "West/" + name + ".csv"]),
    ]),
  )!;
  const a = "East/A.md";
  const d = ["West/D.md", "West/D.wav"];
  const first = gapSelection([a], undefined, east);
  const paths = [a, ...d, "West/E.svg", "loose.pdf"];
  const both = gapSelection(paths, first.evidence, west);
  const plan = lineUp(paths.map(widget), gapSelection(paths, both.evidence).selection)!;
  assert.equal(plan.gaps, 3);
  assert.deepEqual(plan.columns, ["Note", "CSV", "Picture", "Audio", "PDF"]);
  assert.deepEqual(plan.rows.slice(0, plan.sets), [
    { label: "A", paths: [a], missing: ["PDF"] },
    { label: "D", paths: d, missing: ["CSV", "Picture"] },
  ]);
  assert.deepEqual(
    plan.rows.slice(plan.sets).flatMap((row) => row.paths),
    ["West/E.svg", "loose.pdf"],
  );
  assert.equal(plan.places.size, paths.length);
  assert.equal(gapCandidate(plan, 1, ["West/D.svg"])?.path, "West/D.svg");
  assert.deepEqual(both.evidence!.rows, plan.rows.slice(0, plan.sets));

  const partial = gapSelection(toggleFiles(paths, [d[1]!]), both.evidence, west);
  assert.equal(partial.selection?.gaps, 1);
  assert.deepEqual(partial.evidence, first.evidence);
  const again = gapSelection(paths, partial.evidence, west);
  assert.deepEqual(again.selection, both.selection);
  const onlyWest = gapSelection(toggleFiles(paths, [a]), again.evidence);
  assert.equal(onlyWest.selection?.gaps, 2);
  assert.equal(gapSelection([], onlyWest.evidence, east).evidence, undefined);
  assert.deepEqual(gapSelection(paths, onlyWest.evidence, east).selection, both.selection);
});

it("stacks same-name picks once and never takes the first of two loose versions", () => {
  const search = (folder: string) =>
    fileSets(["A.md", "B.md", "B.pdf", "C.md", "C.pdf"].map((file) => folder + "/" + file))!;
  const east = "East/A.md";
  const west = "West/A.md";
  const first = gapSelection([east], undefined, search("East"));
  const both = gapSelection([east, west], first.evidence, search("West"));
  const plan = lineUp([east, west].map(widget), both.selection)!;
  assert.deepEqual(plan.rows, [{ label: "A", paths: [east, west], missing: ["PDF"] }]);
  assert.deepEqual(gapSelection([east], both.evidence).selection, first.selection);
  assert.deepEqual(gapSelection([west], both.evidence).selection?.rows[0]!.paths, [west]);

  const loose = ["Archive/A (1).pdf", "Exports/A.pdf"];
  for (const versions of [loose, loose.toReversed()]) {
    const paths = [east, west, ...versions];
    const selection = gapSelection(paths, both.evidence).selection;
    const mixed = lineUp(paths.map(widget), selection)!;
    assert.deepEqual(mixed.rows, [...plan.rows, { label: "PDF", paths: loose, missing: [] }]);
    assert.equal(gapCandidate(mixed, 0, loose), undefined);
    const after = lineUp(paths.slice(0, -1).map(widget), selection, [mixed])!;
    assert.deepEqual(after.rows[0], plan.rows[0]);
  }
});

it("recognises a newly visible gap on an already picked pair without erasing earlier gaps", () => {
  const pair = ["A.md", "A.svg"];
  const pairs = [...pair, "B.md", "B.svg", "C.md", "C.svg"];
  const complete = gapSelection(pair, undefined, fileSets(pairs));
  const prints = gapSelection(pair, complete.evidence, fileSets([...pairs, "B.pdf", "C.pdf"]));
  assert.deepEqual(prints.selection?.rows[0]!.missing, ["PDF"]);
  const again = gapSelection(pair, prints.evidence, fileSets(pairs));
  assert.deepEqual(again.selection, prints.selection);
  assert.deepEqual(complete.selection?.rows[0]!.missing, []);
});

it("keeps name and folder evidence distinct even when they share a label", () => {
  const named = fileSets(["Jetty.md", "B.md", "B.pdf", "C.md", "C.pdf"])!;
  const folders = fileSets(
    ["Jetty", "Beach", "Market"].flatMap((dir) => [
      "Trip/" + dir + "/notes.md",
      "Trip/" + dir + "/map.svg",
      ...(dir === "Jetty" ? [] : ["Trip/" + dir + "/list.pdf"]),
    ]),
  )!;
  const first = gapSelection(["Jetty.md"], undefined, named);
  const paths = ["Jetty.md", "Trip/Jetty/notes.md", "Trip/Jetty/map.svg"];
  const both = gapSelection(paths, first.evidence, folders);
  const plan = lineUp(paths.map(widget), both.selection)!;
  assert.equal(plan.gaps, 2);
  const keys = plan.rows.map((_, i) => rowKey(plan, i));
  assert.deepEqual(keys.toSorted(), ["folder/Trip/Jetty", "name/jetty"]);
  assert.equal(gapCandidate(plan, keys.indexOf("folder/Trip/Jetty"), ["Jetty.pdf"]), undefined);
  assert.equal(gapCandidate(plan, keys.indexOf("name/jetty"), ["Jetty.pdf"])?.path, "Jetty.pdf");
});

it("keeps a gap picked alone even when the other sets stay in the folder", () => {
  const offered = fileSets(["A.md", "B.md", "B.pdf", "C.md", "C.pdf"])!;
  const picked = pickedSets(offered, ["A.md"])!;
  const only = [widget("A.md", 0)];
  const plan = lineUp(only, picked);
  assert.ok(plan);
  assert.equal(plan.rows.length, 1);
  assert.deepEqual(plan.rows[0]!.missing, ["PDF"]);
  assert.equal(gapCandidate(plan, 0, ["A.pdf"])?.path, "A.pdf");
  const filled = lineUp([...only, widget("A.pdf", 1)], picked)!;
  assert.equal(filled.gaps, 0);
  assert.deepEqual(filled.byPath.get("A.md"), plan.byPath.get("A.md"));
  assert.equal(lineUp(only, picked)!.gaps, 1);
  assert.equal(lineUp([widget("Different.md", 0)], picked), null);
});

it("spots a missing partner in a two-format series without recruiting unrelated folders", () => {
  const plan = fileSets([
    "Notes/Jetty.md",
    "Prints/Jetty.pdf",
    "Notes/Beach.md",
    "Prints/Beach.pdf",
    "Notes/Market.md",
    "Journal/Private.md",
  ])!;
  assert.deepEqual(
    plan.rows.filter((row) => row.missing.length),
    [{ label: "Market", paths: ["Notes/Market.md"], missing: ["PDF"] }],
  );
});

it("recognises a restored arrangement when Undo appends versions and loose files", () => {
  const files = [
    "Notes/Café.md",
    "Notes/Café (1).md",
    "Prints/CAFÉ.pdf",
    "misc/frame-01.png",
    "misc/frame-1.png",
    "misc/receipt.txt",
  ].map(widget);
  const before = lineUp(files)!;
  for (const removed of files) {
    const after = lineUp([...files.filter((file) => file !== removed), removed])!;
    assert.deepEqual(after.rows, before.rows);
    assert.deepEqual(after.places, before.places);
  }
});

it("keeps identical leaf folders distinct below the common drop folder", () => {
  const files = ["drop/East/Trip", "drop/West/Trip"].flatMap((dir) => [
    dir + "/brief.md",
    dir + "/a.png",
  ]);
  const plan = fileSets(files)!;
  assert.equal(plan.by, "folder");
  assert.deepEqual(
    plan.rows.map((row) => row.label),
    ["East/Trip", "West/Trip"],
  );
  assert.deepEqual(
    plan.rows.flatMap((row) => row.paths),
    files,
  );
});

it("offers a single counterpart in the vacant column but never picks between two revisions", () => {
  const files = ["Beach", "Jetty", "Market"].flatMap((name) => [
    "Notes/" + name + ".md",
    "Audio/" + name + ".wav",
    ...(name === "Jetty" ? [] : ["Proofs/" + name + ".pdf"]),
  ]);
  const plan = lineUp(files.map(widget))!;
  const candidate = "Exports/Jetty final.pdf";
  assert.deepEqual(gapCandidate(plan, 1, [...files, "Jetty 2.pdf", candidate]), {
    path: candidate,
    at: { x: plan.byPath.get("Proofs/Beach.pdf")!.x, y: plan.frames[1]!.y },
  });
  assert.equal(gapCandidate(plan, 1, [candidate, "old/Jetty.pdf"]), undefined);
  assert.equal(gapCandidate(plan, 0, [candidate]), undefined);

  const more = [...files, "Beach.csv", "Market.csv"];
  const two = lineUp(more.map(widget))!;
  assert.equal(gapCandidate(two, 1, [candidate, "Jetty.csv"], "PDF")?.path, candidate);
  assert.equal(gapCandidate(two, 1, [candidate, "Jetty.csv", "old/Jetty.pdf"])?.path, "Jetty.csv");
  const filled = [...more, candidate, "Jetty.csv"].map(widget);
  const resumed = lineUp(filled, undefined, [two])!;
  assert.equal(resumed.gaps, 0);
  assert.deepEqual(resumed.rows, lineUp(filled.toReversed(), undefined, [two])!.rows);
  assert.deepEqual(resumed.rows[1]!.paths, [
    "Notes/Jetty.md",
    "Jetty.csv",
    "Audio/Jetty.wav",
    candidate,
  ]);
});

it("keeps both versions, shows the whole row for a gap and won't overwrite a newer move", () => {
  const files = [
    "Audio/Cafe\u0301.wav",
    "Notes/Café.md",
    "Notes/Café (1).md",
    "Audio/Jetty.wav",
    "Notes/Jetty.md",
    "Proofs/Jetty.pdf",
    "Audio/Market.wav",
    "Notes/Market.md",
    "Proofs/Market.pdf",
  ].map(widget);
  const plan = lineUp(files)!;
  assert.equal(plan.gaps, 1);
  assert.deepEqual(plan.rows[0]!.missing, ["PDF"]);
  assert.equal(rowFrame(plan, 0, "PDF"), plan.frames[0]);
  assert.equal(rowFrame(plan, 0, "Note").height, 307 + 24 + 374);
  assert.deepEqual(rowFrame(plan, 1, "PDF"), plan.byPath.get("Proofs/Jetty.pdf"));
  const cards = files.map(({ id, bounds }, z) => ({ id, bounds, z, reference: "doc:" + id }));
  const layout: Layout = {
    id: "test",
    version: 1,
    title: "Test",
    roomId: null,
    channelName: "Test",
    cards,
  };
  const arranged = applyLineUp(layout, layout, plan);
  assert.notEqual(arranged, layout);
  assert.equal(applyLineUp(arranged, arranged, plan), arranged);
  assert.equal(applyLineUp(arranged, layout, plan), arranged);
  assert.deepEqual(
    arranged.cards.map((card) => ({ ...card, bounds: cards[card.z]!.bounds })),
    cards,
  );
  assert.deepEqual(
    layout.cards.map((card) => card.bounds),
    files.map((file) => file.bounds),
  );
  assert.equal(lineUp([...files, { ...files[0]!, id: "same-path" }]), null);
});

it("fits a messy folder in panels with no overlap, lost sources or shuffled sizes", () => {
  const files = Array.from({ length: 360 }, (_, i) => [
    "Interview " + i + ".md",
    "audio/Interview-" + i + ".wav",
    ...(i % 5 ? ["exports/Interview_" + i + "_final.pdf"] : []),
    ...(i % 8 ? [] : ["archive/Interview " + i + " v2.md"]),
    "misc/frame-" + i + ".png",
  ])
    .flat()
    .map(widget);
  const plan = lineUp(files)!;
  assert.equal(plan.sets, 360);
  assert.equal(plan.gaps, 72);
  assert.equal(plan.places.size, files.length);
  for (const { id, bounds } of files) {
    const { x, y, width, height } = plan.places.get(id)!;
    assert.ok(Math.max(Math.abs(x), Math.abs(y)) <= 1_000_000);
    assert.equal(width, bounds.width);
    assert.equal(height, bounds.height);
  }
  const spots = [...plan.places.values()].sort((a, b) => a.y - b.y);
  for (const [i, a] of spots.entries()) {
    for (let j = i + 1; j < spots.length; j++) {
      const b = spots[j]!;
      if (b.y >= a.y + a.height) break;
      assert.ok(b.x >= a.x + a.width || b.x + b.width <= a.x);
    }
  }
});

it("wraps a long version history before one column goes past the canvas coordinate range", () => {
  const files = Array.from({ length: 3000 }, (_, i) => "old/Talk v" + (i + 1) + ".md");
  const plan = lineUp([...files, "photos/Talk.png", "notes/notes.txt"].map(widget))!;
  assert.equal(plan.places.size, files.length + 2);
  assert.ok(plan.frames[0]!.width < 1_000_000);
  assert.ok(plan.frames[1]!.y < 1_000_000);
  assert.ok(plan.frames[1]!.y > plan.frames[0]!.height);
});
