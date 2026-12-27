import type { Command } from "@tiptap/pm/state";
import { recordsOfContainer } from "./bodySequenceGrammar.js";
import { boundary, elementsOf, noteOf, schema, type Person } from "./bodySequenceTestSupport.js";

export type Frame = [id: string, type: string, attrs?: Record<string, unknown>];
export type Row = [path: string[] | null, text: string, attrs?: Record<string, unknown>];

/**
 * A note with a record for every attribute of each container in `frames`, and one line per row:
 * with no boundary of its own when its path is null.
 */
export const noteIn = (frames: readonly Frame[], rows: readonly Row[]) =>
  noteOf(({ sequence, containers }) => {
    for (const [id, type, attrs = {}] of frames)
      for (const [key, value] of recordsOfContainer(schema, { id, type, attrs }))
        containers.set(key, value);
    for (const [path, text, attrs = {}] of rows) {
      if (path) sequence.insertEmbed(sequence.length, boundary({ ...attrs, path }), {});
      sequence.insert(sequence.length, text, {});
    }
  });

export const pathsOf = (a: Person) =>
  elementsOf(a.sequence, "boundary").map(
    (token) =>
      (Object.fromEntries(JSON.parse(token.attrs) as [string, unknown][]) as { path: string[] })
        .path,
  );

export type Act = (a: Person, next: () => number) => boolean;

export const run =
  (command: Command): Act =>
  (a) =>
    command(a.view.state, a.view.dispatch);
