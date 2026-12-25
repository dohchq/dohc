// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deferred } from "../testing/deferred";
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
import { AccountGate } from "./AccountGate";
import { hasKeptRecordDraft } from "./keptRecords";
import { parkedWork } from "./listAccount";
import { tableChangesAtRisk, tableDelivery } from "./transactionalWriteQueue";

// The paths through a change of account that reviews of it found, on the real page.
vi.mock("@dohc/collection-views", async () => (await import("../testing/listPage")).plainBoard);
beforeEach(sizeListPages);
afterEach(async () => {
  cleanup();
  await resetListPages();
});

const hand = listHand();
/** A new row the file kept, which may have run. */
const waitingRow = (value: string) =>
  ({
    key: "k1",
    order: 1,
    kind: "create",
    record: null,
    operationId: "create",
    values: { Name: { value, under: listRules().tables[0]!.fields[0]! as never } },
    baseVersion: 0,
    label: "Created a record",
    undo: false,
    hostEpoch: "epoch",
    uncertain: true,
  }) as never;
const quiet = async () => {
  for (let turn = 0; turn < 3; turn++) await new Promise((resolve) => setTimeout(resolve, 5));
};
async function open(
  place: "here" | "server",
  account: string | null = "A",
  { panel = false, places = 1, ready = true, expired = false } = {},
) {
  const main = listMain(place, listRules({ panel })),
    shell = listShell();
  main.set(account, { expired });
  const view = openListWindow(
    shell,
    Array.from({ length: places }, (_, at) => (
      <section key={at} data-testid={`place ${at}`}>
        {listPlace(shell)}
      </section>
    )),
  );
  if (ready) await listReady();
  const at = (index: number) => listHand(() => screen.getByTestId(`place ${index}`));
  const said = () => [...shell.notices.values()].map(({ words }) => words).join("\n");
  return { main, shell, view, at, said };
}
const enterRow = async (name: string, by = hand) => {
  const input = await by.startRow();
  type(input, name);
  key(input, "Enter");
};
const names = (main: ReturnType<typeof listMain>) =>
  main.created().map((input) => input?.values?.Name);
const wantsOut = () => screen.queryByRole("button", { name: "New record" }) === null;

describe("a list that has just moved to a server", () => {
  it.each(["before A signs out", "while nobody is signed in", "after B signs in"])(
    "never shows or sends A's row as B's, when A's window learns of the move %s",
    async (learns) => {
      const { main, said } = await open("here");
      const input = await hand.startRow();
      type(input, "Secret town");
      main.place = "server";
      // Its row is still on its way to the server as A signs out.
      const slow = deferred<void>();
      main.gate = ({ onlyHere, idempotencyKey }) =>
        idempotencyKey && !onlyHere ? slow.promise : undefined;
      if (learns.startsWith("before")) {
        key(input, "Enter");
        await waitFor(() => expect(main.asked).toHaveLength(2));
      }
      await main.become(null);
      main.gate = undefined;
      slow.resolve();
      await listReady();
      // The signed-out copy still says what A had waiting, as nobody else has signed in.
      if (!learns.startsWith("before")) expect(onScreen()).not.toContain("Secret town");
      if (learns.startsWith("while")) await main.say("onCollectionRulesChanged");
      // Whoever is at the window can't type into a list on a server while signed out.
      await waitFor(() => expect(wantsOut()).toBe(true));
      const asked = main.asked.length;
      await main.become("B");
      await listReady();
      await enterRow("Porto");
      await waitFor(() => expect(names(main)).toEqual(["Porto"]));
      await quiet();
      expect(onScreen()).not.toContain("Secret town");
      expect(said()).not.toContain("Secret town");
      expect(main.asked.slice(asked).map(({ account }) => account)).toEqual(["B"]);
      expect(JSON.stringify([...main.disk.values()])).not.toContain("Secret town");
      expect(parkedWork()).toHaveLength(1);
      await main.become("A");
      // Entered, it goes as A's. Half typed, it waits for A in the panel.
      if (learns.startsWith("before"))
        await waitFor(() => expect(names(main)).toEqual(["Porto", "Secret town"]));
      else await waitFor(() => expect(onScreen(hand.panel())).toContain("Secret town"));
      expect(main.ran.filter(({ account }) => account === "A")).toHaveLength(
        learns.startsWith("before") ? 1 : 0,
      );
    },
  );

  it("sends B's own cell and row once, with A's new record waiting for A", async () => {
    const { main } = await open("here", "A", { panel: true });
    await hand.startPanel();
    const input = await hand.editField("Name");
    type(input, "Secret town");
    key(input, "Enter");
    await main.become("B");
    await listReady();
    main.place = "server";
    const cell = await hand.editCell("Code");
    type(cell, "Porto");
    key(cell, "Enter");
    await waitFor(() => expect(main.ran).toHaveLength(1));
    await quiet();
    expect(main.ran).toMatchObject([{ account: "B", input: { values: { Code: "Porto" } } }]);
    expect(new Set(main.asked.map(({ idempotencyKey }) => idempotencyKey)).size).toBe(1);
    // Neither says anything of A's, and what A holds doesn't stop B from changing the list's fields.
    expect(onScreen()).not.toContain("Secret town");
    expect(hasKeptRecordDraft("home")).toBe(false);
    await main.become("A");
    await waitFor(() => expect(onScreen(hand.panel())).toContain("Secret town"));
  });

  it("takes A's notice along when the move shows in the same moment B signs in", async () => {
    const { main, said } = await open("here");
    main.refuse = () => "not_unique";
    await enterRow("Secret town");
    await waitFor(() => expect(onScreen() + said()).toContain("Secret town"));
    main.refuse = undefined;
    main.place = "server";
    main.set("B");
    await act(async () => {
      await Promise.all([main.say("onCollectionRulesChanged"), main.tell()]);
    });
    await listReady();
    await quiet();
    expect(onScreen() + said()).not.toContain("Secret town");
    await main.become("A");
    await waitFor(() => expect(onScreen() + said()).toContain("Secret town"));
    expect(main.ran).toEqual([]);
  });

  it("a page of nobody's opens again as the first account to sign in, with its row", async () => {
    const { main } = await open("here", null);
    type(await hand.startRow(), "Faro");
    main.place = "server";
    await main.become("A");
    await waitFor(() => expect(onScreen(hand.panel())).toContain("Faro"));
    hand.press("Create record", hand.panel());
    await waitFor(() => expect(names(main)).toEqual(["Faro"]));
    expect(main.ran).toMatchObject([{ account: "A" }]);
  });
});

describe("in several places at once", () => {
  it("a row the list refused A shows in no place of B's, and is A's again", async () => {
    const { main, at } = await open("here", "A", { places: 2 });
    main.refuse = () => "not_unique";
    await enterRow("Secret town", at(0));
    await waitFor(() => expect(onScreen()).toContain("Secret town"));
    main.refuse = undefined;
    await main.become("B");
    await waitFor(() => at(1).cell("Name", 1));
    expect(onScreen()).not.toContain("Secret town");
    await enterRow("Porto", at(1));
    await waitFor(() => expect(names(main)).toEqual(["Porto"]));
    await main.become("A");
    await waitFor(() => expect(onScreen()).toContain("Secret town"));
    expect(names(main)).toEqual(["Porto"]);
  });

  it("a card the list refused A is in no card's page of B's, before or after Escape", async () => {
    const main = listMain("server"),
      shell = listShell();
    main.set("A");
    openListWindow(
      shell,
      ["table", "board"].map((shows) => (
        <section key={shows} data-testid={`${shows} place`}>
          {listPlace(shell, { shows: shows as "table" | "board" })}
        </section>
      )),
    );
    const board = () => within(screen.getByTestId("board place"));
    await waitFor(() => board().getAllByRole("button", { name: "Bea" }));
    main.refuse = () => "not_unique";
    await enterRow(
      "Secret town",
      listHand(() => screen.getByTestId("table place")),
    );
    await waitFor(() => expect(onScreen()).toContain("Secret town"));
    main.refuse = undefined;
    await main.become("B");
    await waitFor(() => fireEvent.click(board().getAllByRole("button", { name: "Bea" })[0]!));
    const card = await screen.findByRole("complementary");
    expect(onScreen()).not.toContain("Secret town");
    key(card, "Escape");
    await quiet();
    expect(onScreen()).not.toContain("Secret town");
    await main.become("A");
    await waitFor(() => expect(onScreen()).toContain("Secret town"));
    expect(names(main)).toEqual([]);
  });

  it("two unfinished records come back one after another, also when A leaves before the second shows", async () => {
    const { main, at } = await open("server", "A", { places: 2, panel: true });
    for (const [index, name] of ["Lisbon", "Faro"].entries()) {
      await at(index).startPanel();
      for (const field of ["Name", "Hidden"]) {
        const input = await at(index).editField(field);
        type(input, name);
        key(input, "Enter");
      }
    }
    const holds = () => ["Lisbon", "Faro"].filter((name) => onScreen().includes(name));
    await main.become("B");
    await waitFor(() => at(1).cell("Name", 1));
    expect(holds()).toEqual([]);
    expect(parkedWork()).toHaveLength(2);
    await main.become("A");
    await waitFor(() => expect(holds()).toHaveLength(1));
    await main.become("B");
    expect(parkedWork()).toHaveLength(2);
    await main.become("A");
    await waitFor(() => expect(holds()).toHaveLength(1));
    const [first] = holds();
    hand.press("Create record", screen.getByRole("complementary"));
    await waitFor(() => expect(names(main)).toEqual([first]));
    await waitFor(() => expect(screen.getByRole("complementary").textContent).not.toContain(first));
    expect(holds()).toHaveLength(2);
    hand.press("Create record", screen.getByRole("complementary"));
    await waitFor(() => expect(names(main)).toHaveLength(2));
    expect(names(main).toSorted()).toEqual(["Faro", "Lisbon"]);
  });

  it("a row saved beside an open relation: the row stays saved and the pick is A's", async () => {
    const { main, at } = await open("here", "A", { places: 2 });
    await at(0).editCell("Friend");
    await at(0).chooseFriend("Bea");
    await enterRow("Lisbon", at(1));
    await waitFor(() => expect(names(main)).toEqual(["Lisbon"]));
    await main.become("B");
    await waitFor(() => at(1).cell("Name", 1));
    expect(at(0).mark("Friend")).toBeNull();
    await main.become("A");
    await waitFor(() => expect(at(0).mark("Friend")).toBe("refused"));
    await quiet();
    expect(names(main)).toEqual(["Lisbon"]);
  });
});

describe("what A leaves behind", () => {
  it("is nothing for a cell opened and not changed, and B's row is B's", async () => {
    const { main } = await open("here");
    await hand.editCell("Name");
    await main.become(null);
    await main.become("B");
    await listReady();
    expect(parkedWork()).toEqual([]);
    await enterRow("Porto");
    await waitFor(() => expect(main.ran).toMatchObject([{ account: "B" }]));
  });

  it("is only the row A had not entered, when Enter opened the next one", async () => {
    const { main } = await open("server");
    await enterRow("Lisbon");
    await waitFor(() => expect(names(main)).toEqual(["Lisbon"]));
    await waitFor(() => expect(hand.editorInput().value).toBe(""));
    type(hand.editorInput(), "Faro");
    await main.become("B");
    await waitFor(() => hand.cell("Name", 2));
    expect(onScreen()).not.toContain("Faro");
    await main.become("A");
    await waitFor(() => expect(onScreen(hand.panel())).toContain("Faro"));
    expect(names(main)).toEqual(["Lisbon"]);
  });

  it("stays A's while A's own list was still loading", async () => {
    const { main, shell, view } = await open("server", "A", { panel: true });
    await hand.startPanel();
    const input = await hand.editField("Name");
    type(input, "Lisbon");
    key(input, "Enter");
    view.unmount();
    const slow = deferred<void>();
    main.gate = ({ operationId }) => (operationId === "read" ? slow.promise : undefined);
    openListWindow(shell, listPlace(shell));
    await quiet();
    await main.become("B");
    main.gate = undefined;
    slow.resolve();
    await listReady();
    expect(onScreen()).not.toContain("Lisbon");
    await main.become("A");
    await waitFor(() => expect(onScreen(hand.panel())).toContain("Lisbon"));
  });

  it("comes back once when A is back before the table let go of its row", async () => {
    const { main } = await open("server");
    type(await hand.startRow(), "Lisbon");
    main.set("B");
    await main.tell("ready", "A");
    await waitFor(() => expect(onScreen(hand.panel())).toContain("Lisbon"));
    hand.press("Cancel", hand.panel());
    await quiet();
    expect(onScreen()).not.toContain("Lisbon");
    expect(main.asked).toEqual([]);
    expect(parkedWork()).toEqual([]);
  });

  it("leaves a notice A dismissed gone, and brings back one A did not", async () => {
    const { main, shell, said } = await open("here");
    type(await hand.editCell("Name"), "first");
    await main.become(null);
    await listReady();
    type(await hand.editCell("Name"), "second");
    await main.become("A");
    await waitFor(() => expect(said()).toContain("first"));
    await main.become("B");
    await listReady();
    expect(said()).not.toContain("You typed");
    await main.become("A");
    await waitFor(() => expect(said()).toContain("first"));
    for (const [identity, notice] of shell.notices)
      if (notice.words.includes("first")) {
        notice.dismiss?.();
        shell.notices.delete(identity);
      }
    await main.become("B");
    expect(parkedWork()).toHaveLength(1);
    await main.become("A");
    await listReady();
    await quiet();
    expect(said()).not.toContain("first");
    expect(hand.mark("Name")).toBe("refused");
  });
});

describe("while an account signs in", () => {
  it("a list that opens says it is loading, and nothing failed", async () => {
    const { main, shell } = await open("server", "A", { ready: false });
    await main.tell("changing");
    main.gate = async ({ action }) => {
      if (action === "describe") throw new Error("the session is changing");
    };
    await main.say("onCollectionRulesChanged");
    await quiet();
    expect([...shell.notices.keys()].filter((id) => id.startsWith("collection-"))).toEqual([]);
    main.gate = undefined;
    await main.become("B");
    await listReady();
  });

  it("a sign-in that fails halfway leaves A's with A, whoever main has then", async () => {
    const { main } = await open("here");
    type(await hand.startRow(), "Lisbon");
    await main.tell("changing");
    expect(hand.editorInput().value).toBe("Lisbon");
    // A's sign-in is already gone from this computer.
    main.set(null);
    await main.tell();
    await listReady();
    expect(onScreen()).not.toContain("Lisbon");
    type(await hand.startRow(), "Faro");
    // From nobody, one that fails changes nothing.
    await main.tell("changing");
    await main.tell();
    expect(hand.editorInput().value).toBe("Faro");
    await main.become("A");
    await waitFor(() => expect(onScreen(hand.panel())).toContain("Lisbon"));
    hand.press("Cancel", hand.panel());
    await waitFor(() => expect(onScreen(hand.panel())).toContain("Faro"));
  });
});

describe("while A's session has run out", () => {
  const expire = (main: ReturnType<typeof listMain>) => main.become("A", { expired: true });

  it("what A enters in a list on a server waits, says why, and saves once A is back", async () => {
    const { main } = await open("server");
    await expire(main);
    const input = await hand.editCell("Name");
    type(input, "Lisbon");
    key(input, "Enter");
    await enterRow("Faro");
    await waitFor(() => expect(onScreen()).toContain("Sign in again to save this"));
    expect(main.asked).toEqual([]);
    await main.become("A");
    await waitFor(() => expect(main.ran).toHaveLength(2));
    await quiet();
    expect(main.asked).toHaveLength(2);
    expect(onScreen()).not.toContain("Sign in again to save this");
  });

  it("a list on this computer saves at once", async () => {
    const { main } = await open("here");
    await expire(main);
    const input = await hand.editCell("Name");
    type(input, "Lisbon");
    key(input, "Enter");
    await waitFor(() => expect(main.ran).toMatchObject([{ onlyHere: true }]));
  });

  it("a new record let go of in another place closes the panel that sent it, so nothing more is typed there", async () => {
    const { main, at } = await open("server", "A", { panel: true, places: 2 });
    const enter = async (name: string) => {
      await at(0).startPanel();
      for (const [field, value] of [
        ["Name", name],
        ["Hidden", "x"],
      ] as const) {
        const input = await at(0).editField(field);
        type(input, value);
        key(input, "Enter");
      }
      at(0).press("Create record", at(0).panel());
    };
    const slow = deferred<void>();
    main.gate = ({ operationId }) => (operationId === "create" ? slow.promise : undefined);
    await enter("Lisbon");
    await waitFor(() => expect(main.asked).toHaveLength(1));
    await expire(main);
    main.gate = undefined;
    slow.resolve();
    const waits = "The new record “Lisbon” is waiting. Sign in again to save this.";
    await waitFor(() => expect(onScreen(screen.getByTestId("place 1"))).toContain(waits));
    at(1).press("Discard");
    await quiet();
    const place = within(screen.getByTestId("place 0"));
    expect(place.queryByRole("complementary")).toBe(null);
    await main.become("A");
    await quiet();
    expect(onScreen()).not.toContain("Lisbon");
    await enter("Porto");
    await waitFor(() => expect(names(main)).toEqual(["Porto"]));
  });

  it.each(["describe", "read"])(
    "a %s already out that answers with the signed-out copy changes nothing on screen",
    async (what) => {
      const { main, shell } = await open("server");
      const input = await hand.startRow();
      type(input, "Lisbon");
      const slow = deferred<void>();
      main.gate = ({ action, operationId }) =>
        action === what || operationId === what ? slow.promise : undefined;
      await main.say("onCollectionCopyChanged");
      await expire(main);
      slow.resolve();
      main.gate = undefined;
      await quiet();
      expect(input.isConnected).toBe(true);
      expect(onScreen()).not.toContain("read-only");
      await main.become("A");
      await quiet();
      expect(hand.editorInput().value).toBe("Lisbon");
      expect([...shell.notices.keys()].filter((id) => id.startsWith("collection-"))).toEqual([]);
      expect(main.asked).toEqual([]);
    },
  );

  it.each(["describe", "read"])(
    "a half-typed row is never created when the first %s after signing in again fails",
    async (what) => {
      const { main, shell } = await open("server");
      type(await hand.startRow(), "Lisbon");
      await expire(main);
      main.gate = async ({ action, operationId }) => {
        if (action === what || operationId === what) throw new Error("no connection");
      };
      await main.become("A");
      await quiet();
      expect(onScreen()).toContain("Lisbon");
      // Whether the list is still there isn't known, so closing it keeps the row instead.
      cleanup();
      await quiet();
      main.gate = undefined;
      openListWindow(shell, listPlace(shell));
      await waitFor(() => expect(onScreen(hand.panel())).toContain("Lisbon"));
      expect(main.asked).toEqual([]);
    },
  );

  it("a change let go of in the signed-out copy never goes", async () => {
    for (const account of ["A", null]) {
      const { main } = await open("server", account, { expired: account !== null, ready: false });
      main.disk.set("k1", waitingRow("Lisbon"));
      await main.say("onCollectionRulesChanged");
      await waitFor(() => expect(onScreen()).toContain("Lisbon"));
      expect(wantsOut()).toBe(true);
      hand.press("Discard");
      await waitFor(() => expect(main.disk.size).toBe(0));
      await main.become("A");
      await listReady();
      await quiet();
      expect(main.asked).toEqual([]);
      expect(onScreen()).not.toContain("Lisbon");
      cleanup();
      await resetListPages();
      sizeListPages();
    }
  });
});

describe("when main doesn't say at start who is signed in", () => {
  it.each([
    ["never answers", () => new Promise<never>(() => {})],
    ["fails every time", () => Promise.reject(new Error("no sign-in could be read"))],
  ])(
    "and %s, a list on this computer opens and takes typing, which is the account's found later",
    async (_, status) => {
      const { main } = await (async () => {
        const main = listMain("here"),
          shell = listShell();
        main.status = status;
        openListWindow(shell, listPlace(shell));
        expect(onScreen()).toContain("waiting for the account");
        await waitFor(() => expect(onScreen()).toContain("Bea"), { timeout: 5000 });
        return { main };
      })();
      await enterRow("Porto");
      await waitFor(() => expect(names(main)).toEqual(["Porto"]));
      await waitFor(() => expect(hand.editorInput().value).toBe(""));
      type(hand.editorInput(), "Lisbon");
      await main.become("A");
      await waitFor(() => expect(onScreen(hand.panel())).toContain("Lisbon"));
      await main.become("B");
      await listReady();
      expect(onScreen()).not.toContain("Lisbon");
      expect(names(main)).toEqual(["Porto"]);
      expect(within(document.body).queryByRole("complementary")).toBeNull();
      fireEvent.click(document.body);
    },
    10_000,
  );
});

describe("a file or import, whoever is signed in", () => {
  const sessions = {
    "nobody signed in": [null, false],
    "the session run out": ["A", true],
    "A signed in": ["A", false],
  } as const;
  const attach = async () => {
    await hand.editCell("File");
    fireEvent.change(document.querySelector('input[type="file"]')!, {
      target: { files: [new File(["x"], "ticket.txt", { type: "text/plain" })] },
    });
  };
  const paste = async () => {
    fireEvent.click(hand.cell("Name"));
    fireEvent.paste(screen.getAllByRole("grid")[0]!, {
      clipboardData: { getData: () => "Lisbon\nFaro" },
    });
    fireEvent.click(await screen.findByRole("button", { name: /^Add 2/ }));
  };

  it.each(Object.keys(sessions) as (keyof typeof sessions)[])(
    "goes into a list on this computer with %s",
    async (session) => {
      const [account, expired] = sessions[session];
      const { main, said } = await open("here", account, { expired });
      await attach();
      await screen.findByText(/ticket.txt · 1 bytes/);
      hand.press("Save");
      await waitFor(() =>
        expect(main.ran.at(-1)?.input?.values).toEqual({ File: "file-0000000000001" }),
      );
      await paste();
      await waitFor(() => expect(main.ran.at(-1)?.rows).toHaveLength(2));
      expect(main.asked).toHaveLength(main.ran.length);
      expect(said()).not.toMatch(/account|upload/);
    },
  );

  it.each([
    ["file", attach],
    ["import", paste],
  ])("a new %s for a list that has moved to a server never runs unseen", async (_, send) => {
    const { main } = await open("here");
    main.place = "server";
    await send();
    await waitFor(() => expect(main.asked).toHaveLength(1));
    await quiet();
    expect(main.ran).toEqual([]);
    // The page reads the list again, so the next try goes as A's to the server.
    await waitFor(() => expect(onScreen()).toContain("From relay.test"));
  });
});

describe("a value picked and not saved comes back as it was picked", () => {
  type Main = ReturnType<typeof listMain>;
  const rule = (main: Main, name: string, more: object) =>
    Object.assign(
      main.rules.tables[0]!.fields.find(({ fieldId }) => fieldId === name)!,
      more,
    );
  const numbered = (main: Main) => {
    rule(main, "Code", { type: "number" });
    main.rows.forEach((row, at) => (row.values.Code = at + 1));
  };
  const picks: Record<string, [string, unknown, (main: Main) => void, () => Promise<unknown>]> = {
    "a record found by a number": ["Friend", 2, numbered, () => hand.chooseFriend("Bea")],
    "no record": [
      "Friend",
      null,
      (main) => (main.rows[0]!.values.Friend = "c2"),
      async () => hand.press("Remove c2 from Friend"),
    ],
    "no file": [
      "File",
      null,
      (main) => (main.rows[0]!.values.File = "file-0000000000001"),
      async () => hand.press("Remove file"),
    ],
    "choices that read like the one before": [
      "Tags",
      ["Red", "Blue"],
      (main) => {
        rule(main, "Tags", { options: ["Red, Blue", "Red", "Blue"] });
        main.rows[0]!.values.Tags = ["Red, Blue"];
      },
      async () => {
        for (const option of ["Red, Blue", "Red", "Blue"]) await hand.chooseTag(option);
      },
    ],
    "no date": ["Day", null, () => {}, async () => type(hand.editorInput(), "")],
  };

  it.each(Object.keys(picks))("on a cell: %s", async (what) => {
    const [name, value, set, pick] = picks[what]!;
    const main = listMain("here"),
      shell = listShell();
    set(main);
    main.set("A");
    openListWindow(shell, listPlace(shell));
    await listReady();
    await hand.editCell(name);
    await pick();
    await main.become("B");
    await listReady();
    expect(parkedWork()).toHaveLength(1);
    await main.become("A");
    await listReady();
    expect(hand.mark(name)).toBe("refused");
    const input = await hand.editCell(name);
    if (name === "Tags") {
      const chosen = await screen.findAllByRole("option", { selected: true });
      return expect(chosen.map(({ textContent }) => textContent)).toEqual(value);
    }
    if (screen.queryByRole("button", { name: "Save" })) hand.press("Save");
    else key(input, "Enter");
    await quiet();
    expect(main.asked.map((asked) => asked.input?.values)).toEqual([{ [name]: value }]);
  });

  const fill = async (...fields: string[]) => {
    for (const field of fields) {
      const input = await hand.editField(field);
      type(input, "Lisbon");
      key(input, "Enter");
    }
  };
  it.each([
    ["a record found by a number", "Friend", 2],
    ["no record", "Friend", null],
    ["no date where the list gives one", "Day", null],
  ])("in a new record: %s", async (what, name, value) => {
    const main = listMain("here", listRules({ panel: true })),
      shell = listShell();
    if (value === 2) numbered(main);
    rule(main, "Day", { default: "2026-11-11" });
    main.set("A");
    openListWindow(shell, listPlace(shell));
    await listReady();
    await hand.startPanel();
    await fill("Name", "Hidden");
    const input = await hand.editField(name);
    if (name === "Day") type(input, "");
    else await hand.chooseFriend("Bea");
    if (what === "no record") {
      hand.press("Save", hand.panel());
      await hand.editField(name);
      hand.press("Remove c2 from Friend");
    }
    await main.become("B");
    await listReady();
    await main.become("A");
    await listReady();
    hand.press("Create record", hand.panel());
    await waitFor(() => expect(main.created()).toHaveLength(1));
    expect(main.created()[0]!.values![name]).toBe(value);
  });

  it("a date not finished in a new record stops its Create, which says why", async () => {
    const { main } = await open("here", "A", { panel: true });
    await hand.startPanel();
    await fill("Name", "Hidden");
    type(await hand.editField("Day"), "2026-1x");
    await main.become("B");
    await listReady();
    await main.become("A");
    await listReady();
    expect(onScreen(hand.panel())).toContain("2026-1x");
    hand.press("Create record", hand.panel());
    await quiet();
    expect(main.asked).toEqual([]);
    expect(onScreen(hand.panel())).toContain("Enter a date");
  });
});

describe("a change let go of in the signed-out copy", () => {
  it("goes from A's file once A signs in, with A's list neither open now nor before", async () => {
    const { main, view } = await open("server", null, { ready: false });
    main.set("A");
    main.set(null);
    main.disk.set("k1", waitingRow("Lisbon"));
    await main.say("onCollectionRulesChanged");
    await waitFor(() => expect(onScreen()).toContain("Lisbon"));
    const remove = main.disk.delete;
    main.disk.delete = () => {
      throw new Error("disk");
    };
    hand.press("Discard");
    await quiet();
    view.rerender(<AccountGate pending={null}>another place</AccountGate>);
    await quiet();
    expect(main.disk.size).toBe(1);
    main.disk.delete = remove;
    await main.become("A");
    await waitFor(() => expect(main.disk.size).toBe(0));
    await waitFor(() => expect(tableChangesAtRisk()).toEqual([]));
    expect(main.asked).toEqual([]);
  });
  it("leaves nothing of A's for B, its record's name included", async () => {
    const { main } = await open("server");
    main.gate = async ({ operationId }) => {
      if (operationId === "edit") throw new Error("lost");
    };
    const input = await hand.editCell("Code");
    type(input, "secret");
    key(input, "Enter");
    await waitFor(() => expect(hand.mark("Code")).toBe("unconfirmed"));
    await waitFor(() => expect(main.disk.size).toBe(1));
    await main.become(null);
    await waitFor(() => expect(hand.mark("Code")).toBe("unconfirmed"));
    hand.press("Discard");
    await waitFor(() => expect(main.disk.size).toBe(0));
    await main.become("B");
    await listReady();
    await quiet();
    expect(tableChangesAtRisk()).toEqual([]);
    expect(tableDelivery("home")).toBeNull();
  });
  it.each([
    ["B", false],
    ["A", false],
    ["B", true],
  ])(
    "leaves no warning when %s signs in before it is off this computer, main's removal failing: %s",
    async (next, fails) => {
      const { main } = await open("server");
      main.gate = async ({ operationId }) => {
        if (operationId === "edit") throw new Error("lost");
      };
      const input = await hand.editCell("Code");
      type(input, "secret");
      key(input, "Enter");
      await waitFor(() => expect(hand.mark("Code")).toBe("unconfirmed"));
      await waitFor(() => expect(main.disk.size).toBe(1));
      await main.become(null);
      await waitFor(() => expect(hand.mark("Code")).toBe("unconfirmed"));
      const remove = main.disk.delete;
      if (fails)
        main.disk.delete = () => {
          throw new Error("disk");
        };
      hand.press("Discard");
      if (fails) await quiet();
      await main.become(next);
      main.disk.delete = remove;
      await listReady();
      await quiet();
      expect([next, tableChangesAtRisk(), tableDelivery("home")]).toEqual([next, [], null]);
    },
  );
});
