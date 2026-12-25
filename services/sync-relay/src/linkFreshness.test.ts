import { afterEach, describe, expect, it, vi } from "vitest";
import {
  effectiveShareSelector,
  fileHalfOfGroup,
  filterOpForShare,
  type GroupShareSelector,
  type ShareSelector,
} from "./shareFilter";
import {
  createShareReadQueries,
  LINK_FRESHNESS_PAGE_BUDGET,
  MAX_REMEMBERED_FRESHNESS,
} from "./shareReadQueries";
import type { SyncRelayLogRow } from "./storage";
import {
  appendLog,
  closeTestStorages,
  json,
  jsonBody,
  linkRequest,
  linkSecret,
  moment,
  putBlob,
  request,
  resetOpSeq,
  testHandler,
  testStorage,
} from "./testing";

type Storage = Parameters<typeof createShareReadQueries>[0];
type Row = Omit<SyncRelayLogRow, "originId" | "originSeq">;

const PAGE = 5;
const SHA = "a".repeat(64);
const CANVAS = "canvas-00000000-0000-4000-8000-000000000001";

/** The log reads freshness makes, over rows held in memory, oldest first. */
function memoryLog(pageSize = PAGE) {
  const rows: SyncRelayLogRow[] = [];
  const lists = new Map<string, string[]>();
  /** Rows the relay applied as another change than the one they say, by sequence. */
  const applied = new Map<number, Pick<Row, "payloadJson">>();
  let read = 0;
  const storage = {
    readShareTx: (run) => run(),
    refusedChange: () => false,
    canvasListFolders: (workspaceId) => [...(lists.get(workspaceId) ?? [])],
    largeFiles: {
      asApplied: <Row extends { relaySeq: number }>(row: Row) => ({
        ...row,
        ...applied.get(row.relaySeq),
      }),
    } as Storage["largeFiles"],
    fetchLogPageDescending: ({ workspaceId, afterRelaySeq, beforeRelaySeq, limit }) => {
      const page = rows
        .filter(
          (row) =>
            row.workspaceId === workspaceId &&
            row.relaySeq > afterRelaySeq &&
            row.relaySeq < (beforeRelaySeq ?? Infinity),
        )
        .reverse()
        .slice(0, limit);
      read += page.length;
      return page;
    },
  } satisfies Partial<Storage>;
  return {
    rows,
    lists,
    applied,
    storage,
    /** Rows fetched since the last call. */
    rowsRead: () => {
      const count = read;
      read = 0;
      return count;
    },
    append(row: Omit<Row, "relaySeq" | "recordedAtMs">) {
      const relaySeq = rows.length + 1;
      rows.push({
        ...row,
        originId: "origin",
        originSeq: relaySeq,
        relaySeq,
        recordedAtMs: 1_000 + relaySeq,
      });
      return relaySeq;
    },
    queries: (size = pageSize) => createShareReadQueries(storage as unknown as Storage, size),
  };
}

const write = (path: string, versionId = "main") => ({
  opKind: "moment.append",
  payloadJson: JSON.stringify({
    versionId,
    operation: "write",
    path,
    payloadAfterPath: path,
    payloadAfterBlobSha256: SHA,
  }),
});

const rename = (before: string, after: string, versionId = "main") => ({
  opKind: "moment.append",
  payloadJson: JSON.stringify({
    versionId,
    operation: "rename",
    path: after,
    payloadBeforePath: before,
    payloadBeforeBlobSha256: SHA,
    payloadAfterPath: after,
    payloadAfterBlobSha256: SHA,
  }),
});

const docs: ShareSelector = { paths: ["docs"], versionId: null, access: "view" };
const known = (relaySeq: number | null) => ({
  lastSettledAtMs: relaySeq === null ? null : 1_000 + relaySeq,
  lastSettledKnown: true,
});
const UNKNOWN = { lastSettledAtMs: null, lastSettledKnown: false };

describe("what a link remembers about the log", () => {
  it("reads only the rows added since the last read", () => {
    const log = memoryLog();
    const queries = log.queries();
    const read = () => queries.newestFilteredOpFreshness("w", () => docs, 0);
    const shared = log.append({ workspaceId: "w", ...write("docs/a.md") });
    for (let index = 0; index < 40; index += 1)
      log.append({ workspaceId: "w", ...write(`private/${index}.md`) });
    expect(read()).toEqual(known(shared));
    log.rowsRead();
    expect(read()).toEqual(known(shared));
    expect(log.rowsRead()).toBe(0);
    log.append({ workspaceId: "w", ...write("private/new.md") });
    expect(read()).toEqual(known(shared));
    expect(log.rowsRead()).toBe(1);
    const newer = log.append({ workspaceId: "w", ...rename("docs/a.md", "private/a.md") });
    expect(read()).toEqual(known(newer));
  });

  it("dates a change as the relay applied it, not as its row says", () => {
    const log = memoryLog();
    const read = () => log.queries().newestFilteredOpFreshness("w", () => docs, 0);
    const first = log.append({ workspaceId: "w", ...write("docs/a.mov") });
    const answer = log.append({ workspaceId: "w", ...write("private/b.mov") });
    expect(read()).toEqual(known(first));
    log.applied.set(answer, write("docs/a.mov"));
    expect(read()).toEqual(known(answer));
  });

  it("stays unknown past the page budget without reading those rows again", () => {
    const log = memoryLog();
    const queries = log.queries();
    const read = () => queries.newestFilteredOpFreshness("w", () => docs, 0);
    const budget = PAGE * LINK_FRESHNESS_PAGE_BUDGET;
    log.append({ workspaceId: "w", ...write("docs/a.md") });
    for (let index = 0; index < budget; index += 1)
      log.append({ workspaceId: "w", ...write(`private/${index}.md`) });
    expect(read()).toEqual(UNKNOWN);
    expect(log.rowsRead()).toBe(budget);
    expect(read()).toEqual(UNKNOWN);
    expect(log.rowsRead()).toBe(0);
    const newer = log.append({ workspaceId: "w", ...write("docs/a.md") });
    expect(read()).toEqual(known(newer));
    // More new rows than the budget hide the answer again, as they would on a first read.
    for (let index = 0; index < budget; index += 1)
      log.append({ workspaceId: "w", ...write(`private/${index}.md`) });
    expect(read()).toEqual(UNKNOWN);
  });

  it("keeps workspaces, epoch floors, versions and paths apart", () => {
    const log = memoryLog();
    const queries = log.queries();
    const read = (workspaceId: string, selector = docs, floor = 0) =>
      queries.newestFilteredOpFreshness(workspaceId, () => selector, floor);
    const first = log.append({ workspaceId: "w", ...write("docs/a.md") });
    const other = log.append({ workspaceId: "other", ...write("docs/a.md") });
    const fork = log.append({ workspaceId: "w", ...write("docs/a.md", "fork") });
    const elsewhere = log.append({ workspaceId: "w", ...write("notes/a.md") });
    for (let pass = 0; pass < 2; pass += 1) {
      expect(read("w")).toEqual(known(first));
      expect(read("other")).toEqual(known(other));
      expect(read("w", { ...docs, versionId: "fork" })).toEqual(known(fork));
      expect(read("w", { ...docs, paths: ["notes"] })).toEqual(known(elsewhere));
      expect(read("w", docs, elsewhere)).toEqual(known(null));
    }
  });

  it("asks again once a canvas gains a list, and for a member's reach every time", () => {
    const log = memoryLog();
    const queries = log.queries();
    const canvas = () =>
      effectiveShareSelector(
        () => log.storage.canvasListFolders("w"),
        { paths: [CANVAS], versionId: null },
        "view",
      ) as ShareSelector;
    const read = (selector: () => ShareSelector) =>
      queries.newestFilteredOpFreshness("w", selector, 0);
    const note = log.append({ workspaceId: "w", ...write(`${CANVAS}/note.md`) });
    const row = log.append({ workspaceId: "w", ...write(`${CANVAS}/list/row.md`) });
    expect(read(canvas)).toEqual(known(row));
    log.lists.set("w", [`${CANVAS}/list`]);
    expect(read(canvas)).toEqual(known(note));

    let hidden = "none";
    const member: ShareSelector = {
      paths: [],
      versionId: null,
      wholeWorkspace: true,
      levelAt: (path) => (path.startsWith(hidden) ? null : "view"),
    };
    expect(read(() => member)).toEqual(known(row));
    hidden = `${CANVAS}/list`;
    expect(read(() => member)).toEqual(known(note));
  });

  it("remembers a bounded number of selectors, and drops the least recently read", () => {
    const log = memoryLog();
    const queries = log.queries();
    const read = (path: string) =>
      queries.newestFilteredOpFreshness("w", () => ({ ...docs, paths: [path] }), 0);
    log.append({ workspaceId: "w", ...write("private/a.md") });
    read("first");
    read("second");
    for (let index = 0; index < MAX_REMEMBERED_FRESHNESS - 2; index += 1) read(`filler-${index}`);
    read("first");
    log.rowsRead();
    read("one-more");
    expect(log.rowsRead()).toBe(1);
    read("first");
    expect(log.rowsRead()).toBe(0);
    read("second");
    expect(log.rowsRead()).toBe(1);
  });
});

describe("ruling out paths before validating them", () => {
  // A whole-version share names no paths, so nothing is ruled out by prefix.
  it.each([
    [".env", "notes.md"],
    ["notes.md", ".env"],
  ])("keeps the visible half of %s moving to %s in a whole-version share", (before, after) => {
    const log = memoryLog();
    const seq = log.append({ workspaceId: "w", ...rename(before, after, "fork") });
    expect(
      log
        .queries()
        .newestFilteredOpFreshness(
          "w",
          () => ({ paths: [], versionId: "fork", access: "view" }),
          0,
        ),
    ).toEqual(known(seq));
  });

  // The reference names no paths and applies the same prefixes in `levelAt`,
  // so every path is validated first and nothing is remembered.
  const reference = (selector: ShareSelector): ShareSelector => {
    const levelAt = (path: string) =>
      (selector.paths.length === 0 ||
        selector.paths.some((root) => path === root || path.startsWith(`${root}/`))) &&
      (!selector.levelAt || selector.levelAt(path) !== null)
        ? ("view" as const)
        : null;
    return selector.versionId === null
      ? { paths: [], versionId: null, wholeWorkspace: true, levelAt }
      : { paths: [], versionId: selector.versionId, access: "view", levelAt };
  };

  function random(seed: number) {
    let state = seed;
    // Mulberry32: nearby seeds must not start alike.
    const next = () => {
      state = (state + 0x6d2b79f5) | 0;
      let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
      mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
      return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
    };
    return {
      next,
      pick: <T>(values: readonly T[]): T => values[Math.floor(next() * values.length)]!,
    };
  }

  const SHARED = [
    "docs/a.md",
    "docs/sub/b.md",
    `${CANVAS}/note.md`,
    "private/x.md",
    "docs/caf\u00e9.md",
  ];
  const PATHS = [
    ...["docs", "docs2/a.md", "docs-a.md", "Docs/a.md", "docs/", "docs//a.md", "./docs/a.md"],
    ...["docs/../private/x.md", "private/y.md", "/docs/a.md", "docs\\a.md", ".env", "docs/.env"],
    ...[CANVAS, `${CANVAS}/list/row.md`, `${CANVAS}/list/dataset.json`],
    ...["docs/cafe\u0301.md", "docs/ a.md", "docs/a.md "],
  ];
  const JUNK = ["", null, 7, undefined, ["docs/a.md"], "docs/a.md", "private/x.md"];

  function randomOp({ next, pick }: ReturnType<typeof random>) {
    const kind = next();
    const admission = next();
    const marks =
      admission < 0.05
        ? { settlementAdmission: { status: "refused", settlementId: "s", reason: "r" } as const }
        : admission < 0.08
          ? ({ relayAdmission: "refused" } as const)
          : {};
    if (kind < 0.08)
      return { opKind: "chat.message.append", payloadJson: '{"path":"docs/a.md"}', ...marks };
    if (kind < 0.1) return { opKind: "moment.append", payloadJson: "{", ...marks };
    if (kind < 0.13)
      return {
        opKind: "version.create",
        payloadJson: JSON.stringify({
          versionId: pick(["fork", "other"]),
          forkSnapshots: [{ path: pick(SHARED), blobSha256: SHA }],
        }),
        ...marks,
      };
    const operation = pick(["write", "write", "rename", "rename", "rename", "delete"]);
    const path = () => pick(next() < 0.6 ? SHARED : PATHS);
    const before = path();
    const after = operation === "rename" ? path() : before;
    const payload: Record<string, unknown> = {
      versionId: next() < 0.75 ? "main" : pick(["fork", "other", null]),
      operation,
      path: after,
      ...(operation === "write" && next() < 0.5
        ? {}
        : { payloadBeforePath: before, payloadBeforeBlobSha256: SHA }),
      ...(operation === "delete" ? {} : { payloadAfterPath: after, payloadAfterBlobSha256: SHA }),
    };
    if (next() < 0.15)
      payload[pick(["path", "beforePath", "payloadBeforePath", "payloadAfterPath", "operation"])] =
        pick(JUNK);
    return { opKind: "moment.append", payloadJson: JSON.stringify(payload), ...marks };
  }

  it("answers as the full filter does over random logs read as they grow", () => {
    const seen = { admitted: 0, unknown: 0, laterKnown: 0, none: 0 };
    for (let seed = 1; seed <= 20; seed += 1) {
      const chance = random(seed);
      const log = memoryLog();
      const queries = log.queries();
      const lists = (workspaceId: string) => () => log.storage.canvasListFolders(workspaceId);
      const selectors = (workspaceId: string): ShareSelector[] => {
        const group = effectiveShareSelector(
          lists(workspaceId),
          { kind: "group", channelWireId: "wire", paths: ["docs", CANVAS], versionId: null },
          "read-write",
        ) as GroupShareSelector;
        return [
          docs,
          { ...docs, paths: ["docs/a.md"] },
          { ...docs, paths: ["private/x.md", "docs/sub"] },
          { ...docs, versionId: "fork" },
          { paths: [], versionId: "fork", access: "view" },
          fileHalfOfGroup(group),
          effectiveShareSelector(
            lists(workspaceId),
            { paths: [CANVAS], versionId: null },
            "view",
          ) as ShareSelector,
        ];
      };
      const floors = new Map([
        ["w", 0],
        ["other", 0],
      ]);
      // Some logs hold mostly work no share selects, so reads run out of budget.
      const quiet = chance.next() < 0.4;
      for (let round = 0; round < 6; round += 1) {
        const added = Math.floor(chance.next() * (quiet ? 160 : 12));
        for (let index = 0; index < added; index += 1) {
          const workspaceId = chance.next() < 0.8 ? "w" : "other";
          const op =
            quiet && chance.next() < 0.995 ? write(`elsewhere/${index}.md`) : randomOp(chance);
          log.append({ workspaceId, ...op });
        }
        if (chance.next() < 0.15) log.lists.set("w", [`${CANVAS}/list`]);
        if (chance.next() < 0.1) floors.set("w", Math.floor(chance.next() * (log.rows.length + 1)));
        for (const workspaceId of ["w", "other"]) {
          for (const selector of selectors(workspaceId)) {
            const floor = floors.get(workspaceId)!;
            const read = (from: ReturnType<typeof log.queries>, by: ShareSelector) =>
              from.newestFilteredOpFreshness(workspaceId, () => by, floor);
            const answer = read(queries, selector);
            const cold = read(log.queries(), reference(selector));
            const complete = read(log.queries(100_000), reference(selector));
            const label = JSON.stringify({ seed, round, workspaceId, selector, floor });
            // A first read gives up where the reference does. A later one may
            // still know, and then it must be right.
            expect(read(log.queries(), selector), label).toEqual(cold);
            expect(answer, label).toEqual(
              cold.lastSettledKnown || answer.lastSettledKnown ? complete : cold,
            );
            seen.unknown += Number(!answer.lastSettledKnown);
            seen.laterKnown += Number(answer.lastSettledKnown && !cold.lastSettledKnown);
            seen.admitted += Number(answer.lastSettledAtMs !== null);
            seen.none += Number(answer.lastSettledKnown && answer.lastSettledAtMs === null);
          }
        }
      }
      // The log a new recipient reads goes through the same early check.
      for (const row of log.rows) {
        if (row.opKind !== "moment.append") continue;
        for (const selector of selectors(row.workspaceId)) {
          expect(
            filterOpForShare(selector, row.opKind, row.payloadJson),
            JSON.stringify({ selector, payload: row.payloadJson }),
          ).toEqual(filterOpForShare(reference(selector), row.opKind, row.payloadJson));
        }
      }
    }
    for (const count of Object.values(seen))
      expect(count, JSON.stringify(seen)).toBeGreaterThan(50);
  });
});

describe("a link on the relay", () => {
  afterEach(closeTestStorages);

  it("reads no earlier rows again, names a new change, and refuses once revoked", async () => {
    resetOpSeq();
    const storage = await testStorage();
    const h = testHandler(storage);
    const workspace = "link-freshness";
    await h(request("owner", "/sync/workspaces", jsonBody({ workspaceId: workspace })));
    for (const content of ["shared", "x"]) await putBlob(h, "owner", workspace, content);
    const append = (ops: Parameters<typeof appendLog>[3]) => appendLog(h, "owner", workspace, ops);
    await append([
      moment("docs/shared.md", "shared", { recordedAtMs: 5 }),
      ...Array.from({ length: 30 }, (_, index) => moment(`private/${index}.md`, "x")),
    ]);
    const share = await json(
      await h(
        request(
          "owner",
          `/sync/${workspace}/shares`,
          jsonBody({ recipientUserId: "recipient", paths: ["docs/shared.md"], access: "view" }),
        ),
      ),
    );
    const link = await json(
      await h(
        request(
          "owner",
          `/sync/${workspace}/shares/${String(share.shareId)}/links`,
          jsonBody({ access: "view" }),
        ),
      ),
    );
    const { capabilityToken } = await json(
      await h(request(null, "/sync/link-exchange", jsonBody({ secret: linkSecret(link.url) }))),
    );
    const pages = vi.spyOn(storage, "fetchLogPageDescending");
    const read = async (route: "share" | "current") => {
      pages.mockClear();
      const response = await h(linkRequest(String(capabilityToken), `/sync/link/${route}`));
      const rows = pages.mock.results.reduce(
        (sum, result) => sum + (result.value as unknown[]).length,
        0,
      );
      const { lastSettledAtMs, lastSettledKnown } = await json(response);
      return { status: response.status, rows, lastSettledAtMs, lastSettledKnown };
    };
    const settled = { status: 200, lastSettledAtMs: 5, lastSettledKnown: true };
    expect(await read("share")).toEqual({ ...settled, rows: 31 });
    expect(await read("share")).toEqual({ ...settled, rows: 0 });
    expect(await read("current")).toEqual({ ...settled, rows: 0 });
    await append([moment("private/later.md", "x")]);
    expect(await read("current")).toEqual({ ...settled, rows: 1 });
    const before = { beforePath: "docs/shared.md", beforeContent: "shared" };
    await append([moment("docs/shared.md", "x", { recordedAtMs: 9, ...before })]);
    expect(await read("share")).toEqual({ ...settled, lastSettledAtMs: 9, rows: 1 });

    const revoked = await h(
      request(
        "owner",
        `/sync/shares/${String(share.shareId)}/revoke`,
        jsonBody({ grantId: link.grantId, workspaceId: workspace, expectedDependentGrantIds: [] }),
      ),
    );
    expect(revoked.status).toBe(200);
    for (const route of ["share", "current"] as const)
      expect(await read(route)).toMatchObject({ status: 404, rows: 0 });
  });
});
