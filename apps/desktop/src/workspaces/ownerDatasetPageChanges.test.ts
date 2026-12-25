import { afterEach, expect, it } from "vitest";
import { id, startTestRelay, type Around } from "./serverCollectionsTestRelay";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type PageBody = { records: Array<{ byteLength: number }>; changes?: Array<string | null> };
/** Changes the pages the server sends on their way to one computer. */
const pages =
  (change: (page: PageBody) => PageBody): Around =>
  async (path, go) => {
    const response = await go();
    if (!path.endsWith("/replica/page")) return response;
    return Response.json(change((await response.json()) as PageBody));
  };

async function listWithEdits(names: string[]) {
  const relay = await startTestRelay();
  cleanups.push(() => relay.close());
  await relay.activate();
  const writer = await relay.computer();
  const add = async (...added: string[]) => {
    for (const name of added) await writer.write(id(5), { values: { [id(4)]: name } });
  };
  await add(...names);
  return { relay, add, writer };
}
type Computer = Awaited<ReturnType<Awaited<ReturnType<typeof startTestRelay>>["computer"]>>;
const asked = (computer: Computer, action: string) =>
  computer.trips.filter((trip) => trip.endsWith(`/replica/${action}`)).length;
const names = async (computer: Computer) =>
  ((await computer.read()).result as Array<{ name: string }>).map((row) => row.name);
/** Reads until the copy shows `count` rows. */
async function shows(computer: Computer, count: number) {
  await expect.poll(async () => (await names(computer)).length, { timeout: 20_000 }).toBe(count);
}

const edits = Array.from({ length: 40 }, (_, index) => `Row ${10 + index}`);

it("brings in many edits with the pages that list them, and only the starting version on its own", async () => {
  const { relay, add } = await listWithEdits(edits);
  const computer = await relay.computer();
  await computer.open();
  expect(await names(computer)).toEqual(edits);
  expect([asked(computer, "page"), asked(computer, "blob")]).toEqual([2, 1]);

  // A computer that comes back asks for no change on its own.
  await add("Row 50", "Row 51");
  await shows(computer, 42);
  expect(asked(computer, "blob")).toBe(1);
}, 60_000);

it("fetches each change on its own from a server that sends none with the page, or only some", async () => {
  const { relay } = await listWithEdits(edits.slice(0, 5));
  const older = await relay.computer();
  older.around(pages(({ changes: _changes, ...page }) => page));
  await older.open();
  expect(await names(older)).toEqual(edits.slice(0, 5));
  expect(asked(older, "blob")).toBe(6);

  // What doesn't fit in the page arrives as null.
  const some = await relay.computer();
  some.around(
    pages((page) => ({
      ...page,
      changes: page.changes!.map((change, index) => (index % 2 ? null : change)),
    })),
  );
  await some.open();
  expect(await names(some)).toEqual(edits.slice(0, 5));
  expect(asked(some, "blob")).toBe(3);
}, 60_000);

it("catches up past an edit that changed nothing", async () => {
  const { relay, add, writer } = await listWithEdits(["Row 10"]);
  const away = await relay.computer();
  await away.open();
  // The value the record already has: an edit with no bytes.
  await writer.write(id(7), { id: 1, name: "Row 10" });
  await add("Row 11");

  const computer = await relay.computer();
  const lengths: number[] = [];
  computer.around(
    pages((page) => {
      lengths.push(...page.records.map((record) => record.byteLength));
      return page;
    }),
  );
  await computer.open();
  expect(lengths).toContain(0);
  expect(await names(computer)).toEqual(["Row 10", "Row 11"]);
  expect(asked(computer, "blob")).toBe(1);
  await shows(away, 2);
}, 60_000);

it("refuses a page whose changes are wrong and keeps the copy it had", async () => {
  const { relay, add } = await listWithEdits(["Row 10"]);
  const computer = await relay.computer({ retryMs: 60_000 });
  await computer.open();
  let shown = ["Row 10"];
  const flipped = (change: string) => {
    const bytes = Buffer.from(change, "base64");
    bytes[bytes.length - 1]! ^= 1;
    return bytes.toString("base64");
  };
  const wrong: Record<string, (changes: string[]) => string[]> = {
    "a wrong checksum": ([first, second]) => [first!, flipped(second!)],
    "a wrong length": ([first, second]) => [
      first!,
      Buffer.from(second!, "base64").subarray(1).toString("base64"),
    ],
    "a missing change": ([first]) => [first!],
    "a wrong order": ([first, second]) => [second!, first!],
  };
  let row = 11;
  for (const [what, spoil] of Object.entries(wrong)) {
    const added = [`Row ${row++}`, `Row ${row++}`];
    await add(...added);
    const received: unknown[] = [];
    computer.around(
      pages((page) => {
        const changes = page.changes as string[];
        received.push(changes.length);
        return { ...page, changes: spoil(changes) };
      }),
    );
    const refused = computer.updated(id(1));
    await computer.read();
    await refused;
    expect(received, what).toContain(2);
    expect(await computer.read(), what).toMatchObject({
      result: shown.map((name) => ({ name })),
      copy: { offline: true, updateFailed: true },
    });

    // The same edits from a server that sends them right bring the copy up to date.
    computer.around(undefined);
    shown = [...shown, ...added];
    await shows(computer, shown.length);
    expect(await names(computer), what).toEqual(shown);
    await expect
      .poll(async () => (await computer.read()) as object)
      .toMatchObject({ copy: { offline: false } });
  }
}, 60_000);
