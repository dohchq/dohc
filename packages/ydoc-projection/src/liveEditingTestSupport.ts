import * as Y from "yjs";

export function random(seed: number) {
  let state = seed >>> 0;
  return (below: number) => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) % below;
  };
}

/** One editor's page, whose every change is one update. */
export function editorOf(note: Y.Doc, clientID: number) {
  const page = new Y.Doc({ gc: false });
  page.clientID = clientID;
  Y.applyUpdate(page, Y.encodeStateAsUpdate(note));
  return {
    page,
    change(edit: () => void): Uint8Array | undefined {
      let sent: Uint8Array | undefined;
      const hear = (update: Uint8Array) => (sent = update);
      page.on("update", hear);
      try {
        page.transact(edit);
      } finally {
        page.off("update", hear);
      }
      return sent;
    },
  };
}

/** Every text an editor can type into: the one sequence, or each line of a first-format body. */
export function textsOf(page: Y.Doc): Y.Text[] {
  if (page.getMap("meta").get("schemaVersion") === 2) return [page.getText("sequence")];
  const texts: Y.Text[] = [];
  const visit = (parent: Y.XmlFragment | Y.XmlElement) => {
    for (const child of parent.toArray()) {
      if (child instanceof Y.XmlText) texts.push(child);
      else if (child instanceof Y.XmlElement) visit(child);
    }
  };
  visit(page.getXmlFragment("body"));
  return texts;
}
