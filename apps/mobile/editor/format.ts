import { readsBodySequence } from "@dohc/ydoc-projection/body-sequence-yjs";
import type * as Y from "yjs";
import { post } from "./bridge";

/** Whether the editor opens the note: only a note in format 2. */
export const opensFormat = (doc: Y.Doc) => readsBodySequence(doc);

export const refuseFormat = () => post("unsupportedFormat");
