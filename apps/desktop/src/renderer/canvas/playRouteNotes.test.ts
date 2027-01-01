import { expect, it, vi } from "vitest";
import { wikilinkTargets } from "../editor/wikilinkTarget";
import { canvasContext } from "./canvasContext.testSupport";
import { readTakeNotes } from "./canvasTakeNotes";
import { readPlayPaths } from "./playRouteNotes";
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
) {
  const notes: [StoryFile, StoryFile] = [vans, boats];
  vi.mocked(verifyStoryFiles).mockResolvedValue(
    new Set([...unplaced, ...[...notes, ...stops].map((s) => s.source.path)]),
  );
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
      { from: "shop", to: "market", label: "Vans · Take the van." },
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
