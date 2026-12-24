// @vitest-environment jsdom
import { cleanup, configure, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  key,
  listHand,
  listMain,
  listPlace,
  listReady,
  listRules,
  listShell,
  onScreen,
  openListWindow,
  resetListPages,
  sizeListPages,
  type,
} from "../testing/listPage";
import { collectionWriteFailures } from "./collections/recordFieldWrites";
import { parkedWork } from "./listAccount";

// Whose unfinished typing is whose, on the real page. Every kind of it, in a list on this computer and in one on
// a server, is left open while each thing that can happen to the window's account happens.
vi.mock("@dohc/collection-views", async () => (await import("../testing/listPage")).plainBoard);
configure({ asyncUtilTimeout: 2000 });
beforeEach(sizeListPages);
afterEach(async () => {
  cleanup();
  await resetListPages();
});

const hand = listHand();
/** What a person types, and what tells it apart on screen and in a request. */
interface Typing {
  start(): Promise<unknown>;
  shown: () => unknown;
  sent: RegExp;
}
interface Kind {
  rules?: { panel?: boolean };
  shows?: "board";
  /** A new record, which comes back in the panel. Other typing comes back on its cell. */
  draft?: true;
  /** What the list's first record holds before. */
  holds?: Record<string, string>;
  mine: Typing;
  /** The same kind of typing by someone else, or by the same person later. */
  other: Typing;
}
const reads = (text: string) => () => expect(onScreen()).toContain(text);
const inCell = (name: string, text: string) => () => {
  expect(hand.cell(name).textContent).toContain(text);
  expect(hand.mark(name)).toBe("refused");
};
const cell = (name: string, value: string, text = value): Typing => ({
  start: async () => type(await hand.editCell(name), value),
  shown: inCell(name, text),
  sent: new RegExp(`"${name}":"${value}"`),
});
const row = (name: string, amount?: string): Typing => ({
  start: async () => {
    type(await hand.startRow(), name);
    if (amount === undefined) return;
    key(hand.editorInput(), "Tab");
    type(await hand.openEditor("F2"), amount);
  },
  shown: () => {
    const panel = within(hand.panel());
    expect(panel.getByRole("heading").textContent).toBe("New record");
    expect(onScreen(hand.panel())).toContain(name);
    if (amount !== undefined) expect(onScreen(hand.panel())).toContain(amount);
  },
  sent: new RegExp(name),
});
const panel = (name: string, more?: () => Promise<unknown>, text = /./): Typing => ({
  start: async () => {
    await hand.startPanel();
    const input = await hand.editField("Name");
    type(input, name);
    key(input, "Enter");
    await more?.();
  },
  shown: () => {
    expect(onScreen(hand.panel())).toContain(name);
    expect(onScreen(hand.panel())).toMatch(text);
  },
  sent: new RegExp(name),
});
const kinds: Record<string, Kind> = {
  "text in a cell": { mine: cell("Name", "Lisbon"), other: cell("Name", "Faro") },
  "text its field can't take": { mine: cell("Amount", "many"), other: cell("Amount", "few") },
  "a relation": {
    mine: {
      start: async () => {
        await hand.editCell("Friend");
        await hand.chooseFriend("Bea");
      },
      shown: () => {
        expect(hand.cell("Friend").textContent).toMatch(/Bea|c2/);
        expect(hand.mark("Friend")).toBe("refused");
      },
      sent: /"Friend":"c2"/,
    },
    other: {
      start: async () => {
        await hand.editCell("Friend");
        await hand.chooseFriend("Alice");
      },
      shown: () => {
        expect(hand.cell("Friend").textContent).toMatch(/Alice|c1/);
        expect(hand.mark("Friend")).toBe("refused");
      },
      sent: /"Friend":"c1"/,
    },
  },
  "a relation taken away": {
    holds: { Friend: "c2" },
    mine: {
      start: async () => {
        await hand.editCell("Friend");
        hand.press("Remove c2 from Friend");
      },
      shown: () => {
        expect(hand.cell("Friend").textContent).not.toMatch(/Bea|c2|Alice|c1/);
        expect(hand.mark("Friend")).toBe("refused");
      },
      sent: /"Friend":(null|"")/,
    },
    other: {
      start: async () => {
        await hand.editCell("Friend");
        await hand.chooseFriend("Alice");
      },
      shown: () => {
        expect(hand.cell("Friend").textContent).toMatch(/Alice|c1/);
        expect(hand.mark("Friend")).toBe("refused");
      },
      sent: /"Friend":"c1"/,
    },
  },
  "several choices": {
    mine: {
      start: async () => {
        await hand.editCell("Tags");
        await hand.chooseTag("Blue");
      },
      shown: inCell("Tags", "Blue"),
      sent: /"Tags":\["Blue"\]/,
    },
    other: {
      start: async () => {
        await hand.editCell("Tags");
        await hand.chooseTag("Red");
      },
      shown: inCell("Tags", "Red"),
      sent: /"Tags":\["Red"\]/,
    },
  },
  "a date": {
    mine: cell("Day", "2026-12-05", "Dec 5"),
    other: cell("Day", "2026-12-06", "Dec 6"),
  },
  "a date not finished": { mine: cell("Day", "2026-1x"), other: cell("Day", "2026-2x") },
  "a cleared date": {
    mine: {
      start: async () => type(await hand.editCell("Day"), ""),
      shown: () => {
        expect(hand.cell("Day").textContent).not.toContain("Dec");
        expect(hand.mark("Day")).toBe("refused");
      },
      sent: /"Day":null/,
    },
    other: cell("Day", "2026-12-06", "Dec 6"),
  },
  "a record's name": {
    mine: {
      start: async () => {
        hand.press("Open Alice");
        type(await hand.editField("Name"), "Lisbon");
      },
      shown: inCell("Name", "Lisbon"),
      sent: /Lisbon/,
    },
    other: cell("Name", "Faro"),
  },
  "a new row": { draft: true, mine: row("Lisbon"), other: row("Faro") },
  "a new row with text its field can't take": {
    draft: true,
    mine: row("Lisbon", "many"),
    other: row("Faro", "few"),
  },
  "a new record in the panel": {
    draft: true,
    rules: { panel: true },
    mine: panel("Lisbon"),
    other: panel("Faro"),
  },
  "a new record with a field's editor open": {
    draft: true,
    rules: { panel: true },
    mine: panel("Lisbon", async () => type(await hand.editField("Hidden"), "at sea"), /at sea/),
    other: panel("Faro", async () => type(await hand.editField("Hidden"), "at home"), /at home/),
  },
  "a new record with a relation's editor open": {
    draft: true,
    rules: { panel: true },
    mine: panel(
      "Lisbon",
      async () => {
        await hand.editField("Friend");
        await hand.chooseFriend("Bea");
      },
      /Bea|c2/,
    ),
    other: panel("Faro"),
  },
  "a board's new card": {
    draft: true,
    shows: "board",
    mine: {
      start: async () => {
        fireEvent.click(await screen.findByRole("button", { name: "New in Done" }));
        type(await screen.findByLabelText("Card name"), "Lisbon");
      },
      shown: reads("Lisbon"),
      sent: /Lisbon/,
    },
    other: {
      start: async () => {
        fireEvent.click(await screen.findByRole("button", { name: "New in Done" }));
        type(await screen.findByLabelText("Card name"), "Faro");
      },
      shown: reads("Faro"),
      sent: /Faro/,
    },
  },
};
type Place = "here" | "server";
const cases = Object.keys(kinds).flatMap((kind) =>
  (["here", "server"] as const).map((place) => [kind, place] as const),
);
const quiet = async () => {
  for (let turn = 0; turn < 3; turn++) await new Promise((resolve) => setTimeout(resolve, 5));
};

describe.each(cases)("%s, in a list %s", (name, place: Place) => {
  const kind = kinds[name]!,
    { mine, other } = kind;
  const open = async (account: string | null) => {
    const main = listMain(place, listRules(kind.rules)),
      shell = listShell();
    Object.assign(main.rows[0]!.values, kind.holds);
    main.set(account);
    openListWindow(shell, listPlace(shell, kind.shows ? { shows: kind.shows } : {}));
    await listReady();
    const said = () => [...shell.notices.values()].map(({ words }) => words).join("\n");
    /** Nothing of it is anywhere the person now at the window can see, and none of it ran. */
    const hidden = (typing: Typing) => {
      expect(typing.shown).toThrow();
      expect(said()).not.toContain("You typed");
      expect(collectionWriteFailures()).toEqual([]);
      never(typing);
    };
    const never = (typing: Typing) => {
      const edits = main.asked.filter(({ operationId }) => operationId === "edit" || kind.draft);
      expect(JSON.stringify(edits)).not.toMatch(typing.sent);
    };
    const back = async (typing: Typing) => {
      await listReady();
      await waitFor(typing.shown);
      never(typing);
    };
    return { main, shell, said, hidden, back, never };
  };
  /** What the person at the window now does saves as theirs. */
  const works = async (main: ReturnType<typeof listMain>, account: string) => {
    if (kind.shows) {
      fireEvent.click(await screen.findByRole("button", { name: "New in Done" }));
      type(await screen.findByLabelText("Card name"), "Porto");
      key(screen.getByLabelText("Card name"), "Enter");
    } else {
      const input = await hand.editCell("Code", 1);
      type(input, "Porto");
      key(input, "Enter");
    }
    await waitFor(() => expect(main.ran).toHaveLength(1));
    await quiet();
    expect(main.ran).toHaveLength(1);
    expect(JSON.stringify(main.ran[0]!.input)).toContain("Porto");
    expect(main.ran[0]!.account).toBe(account);
    if (kind.shows) fireEvent.keyDown(screen.getByLabelText("Card name"), { key: "Escape" });
  };

  it("A to B to A: never B's, and A's again", async () => {
    const { main, hidden, back } = await open("A");
    await mine.start();
    await main.become("B");
    await listReady();
    hidden(mine);
    expect(parkedWork()).toHaveLength(1);
    await works(main, "B");
    hidden(mine);
    await main.become("A");
    await back(mine);
    expect(parkedWork()).toEqual([]);
    expect(main.ran).toHaveLength(1);
  });

  it("A signs out, someone types, then A: both are A's", async () => {
    const { main, hidden, back, said, never } = await open("A");
    await mine.start();
    await main.become(null);
    await listReady();
    hidden(mine);
    expect(parkedWork()).toHaveLength(1);
    if (place === "server") {
      expect(screen.queryByRole("button", { name: "New record" })).toBeNull();
    } else {
      await other.start();
    }
    await main.become("A");
    await listReady();
    if (place === "server") return back(mine);
    if (kind.draft) {
      // One after another in the panel.
      await back(mine);
      hand.press("Cancel", hand.panel());
      await back(other);
    } else {
      // The newer text has the cell, and the older one is in Notices.
      await back(other);
      await waitFor(() => expect(said()).toContain("You typed"));
      never(mine);
    }
    expect(parkedWork()).toEqual([]);
    expect(main.asked).toEqual([]);
  });

  it("A signs out, someone types, then B: only that is B's", async () => {
    const { main, hidden, back } = await open("A");
    await mine.start();
    await main.become(null);
    await listReady();
    if (place === "here") await other.start();
    await main.become("B");
    await listReady();
    if (place === "here") await back(other);
    hidden(mine);
    expect(parkedWork()).toHaveLength(1);
    await main.become("A");
    await back(mine);
    hidden(other);
    expect(parkedWork()).toHaveLength(place === "here" ? 1 : 0);
  });

  it.skipIf(place === "server")("never signed in, then A, then B: it is A's", async () => {
    const { main, hidden, back } = await open(null);
    await mine.start();
    await main.become("A");
    await back(mine);
    await main.become("B");
    await listReady();
    hidden(mine);
    await main.become("A");
    await back(mine);
  });

  /** Whatever the person is in the middle of stays as it is, cursor included. */
  const stays = async (happens: () => Promise<unknown>) => {
    const focus = document.activeElement,
      at = document.querySelector("[data-cell-editor], [aria-label='Card name']") ?? hand.panel(),
      text = onScreen();
    await happens();
    await quiet();
    expect(at.isConnected).toBe(true);
    expect(document.activeElement).toBe(focus);
    expect(onScreen()).toBe(text);
  };

  it("A's session runs out, then A: it stays open and sends nothing", async () => {
    const { main } = await open("A");
    await mine.start();
    await stays(() => main.become("A", { expired: true }));
    await stays(() => main.become("A"));
    expect(main.asked).toEqual([]);
  });

  it("A's session runs out, then B, then A", async () => {
    const { main, hidden, back } = await open("A");
    await mine.start();
    await main.become("A", { expired: true });
    await main.become("B");
    await listReady();
    hidden(mine);
    expect(parkedWork()).toHaveLength(1);
    await main.become("A");
    await back(mine);
  });

  it("A again, with a new session or relay address: it stays open", async () => {
    const { main } = await open("A");
    await mine.start();
    await stays(async () => {
      await main.tell("changing");
      await main.become("A", { relay: "new.test" });
    });
    expect(main.asked).toEqual([]);
  });
});
