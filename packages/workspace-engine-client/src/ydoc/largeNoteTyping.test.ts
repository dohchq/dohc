import { expect, it } from "vitest";
import * as Y from "yjs";
import { YdocLoopbackEngine } from "../testing/ydocLoopbackEngine";
import { openEngineYdocProviderSession } from "./ydocProviderSession";

const KEYS = 41;

async function keystrokeMedianMs(paragraphs: number, words = 1): Promise<number> {
  const engine = new YdocLoopbackEngine();
  engine.seedFile({ workspace: "w", versionId: "v", path: "n.md", content: "" });
  const provider = await openEngineYdocProviderSession({
    transport: engine,
    workspace: "w",
    versionId: "v",
    path: "n.md",
    contentKind: "richdoc",
    onRemoteUpdate: () => undefined,
    scheduleSettle: () => () => undefined,
  });
  const editor = new Y.Doc();
  Y.applyUpdate(editor, provider.initialUpdate);
  const sequence = editor.getText("sequence");
  const seeded = Y.encodeStateVector(editor);
  let target = 0;
  editor.transact(() => {
    for (let index = 0; index < paragraphs; index++) {
      const paragraph = new Y.XmlElement("block");
      paragraph.setAttribute("type", "paragraph");
      paragraph.setAttribute("path", [] as never);
      sequence.insertEmbed(sequence.length, paragraph, {});
      sequence.insert(sequence.length, `Paragraph ${index} keeps 😀 ordinary prose and `, {});
      for (let word = 0; word < words; word++)
        sequence.insert(
          sequence.length,
          `bold word ${word} 😀 `,
          word % 2 === 0 ? { bold: {} } : {},
        );
      if (index === Math.floor(paragraphs / 2)) target = sequence.length;
    }
  });
  await provider.applyLocalUpdate(Y.encodeStateAsUpdate(editor, seeded), { armSettle: false });
  const samples: number[] = [];
  for (let key = 0; key < KEYS + 5; key++) {
    const before = Y.encodeStateVector(editor);
    sequence.insert(target++, "x", {});
    const update = Y.encodeStateAsUpdate(editor, before);
    const startedAt = performance.now();
    const recorded = provider.applyLocalUpdate(update, { armSettle: false });
    if (key >= 5) samples.push(performance.now() - startedAt);
    await recorded;
  }
  await provider.evict();
  return samples.sort((a, b) => a - b)[Math.floor(KEYS / 2)]!;
}

it("takes a typed character in a long note as fast as in a short one", async () => {
  // 25 and 33 times the short note's text: a keystroke whose cost grows with the note
  // takes well over the bound, while setting the note up stays cheap.
  const short = await keystrokeMedianMs(40);
  expect(await keystrokeMedianMs(1_000)).toBeLessThan(short * 4 + 0.5);
  expect(await keystrokeMedianMs(1, 5_000)).toBeLessThan(short * 4 + 0.5);
}, 60_000);
