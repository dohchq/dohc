import {
  type CliRequestWithoutToken,
  type CliResultByVerb,
  type CliVerb,
} from "@dohc/cli/protocol";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  createRecord,
  queryCollection,
  pressButton,
  readRecord,
  setRecordFields,
  type ToolContext,
} from "./tools";

const record = {
  id: "rec_abcdefghijklmnopqrstuvwxyz",
  path: "tasks/write-brief.md",
  conflicted: false,
  values: [
    {
      field: "status",
      value: "open",
      validation: { status: "valid" as const },
      resolvedRelations: [],
    },
  ],
};

const collection = {
  path: "tasks",
  status: "valid" as const,
  reasons: [],
};

const results = {
  collectionQuery: {
    ok: true,
    collection,
    records: [record],
    groups: null,
    nextCursor: null,
  },
  collectionRecord: {
    ok: true,
    collection,
    record,
    history: [
      {
        historyId: 7,
        field: "status",
        previous: { present: false, value: null },
        next: { present: true, value: "open" },
        authorOriginId: "origin_agent",
        actorKind: "agent" as const,
        onBehalfOf: "public-holder",
        depth: 0,
        recordedAtMs: 20,
        automationRun: null,
        linkAuthor: {
          kind: "link",
          grantId: "link",
          grantGeneration: 2,
          publicPrincipalId: "public-holder",
        },
      },
    ],
  },
  collectionSetFields: {
    ok: true,
    recordPath: record.path,
  },
  collectionCreateRecord: {
    ok: true,
    recordId: record.id,
    recordPath: record.path,
  },
} satisfies {
  [
    Verb in Extract<
      CliVerb,
      "collectionQuery" | "collectionRecord" | "collectionSetFields" | "collectionCreateRecord"
    >
  ]: CliResultByVerb[Verb];
};

async function withWorkspace<T>(fn: (ctx: ToolContext) => Promise<T>): Promise<T> {
  const base = await mkdtemp(join(tmpdir(), "dohc-mcp-collections-test-"));
  const root = join(base, "ws");
  const home = join(base, "home");
  await mkdir(root, { recursive: true });
  await mkdir(home, { recursive: true });
  try {
    return await fn({ root, home });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

describe("desktop CLI collection proxy", () => {
  it("refuses a traversal path before any transport call", async () => {
    await withWorkspace(async (base) => {
      const request = vi.fn(async () => results.collectionQuery);
      const ctx: ToolContext = { ...base, request };

      for (const result of [
        await queryCollection(ctx, { collectionPath: "../outside" }),
        await readRecord(ctx, { collectionPath: "../outside", recordId: record.id }),
        await setRecordFields(ctx, {
          recordPath: "../outside/task.md",
          fields: { status: "done" },
        }),
        await createRecord(ctx, { collectionPath: "../outside", name: "task" }),
      ]) {
        expect(result).toMatchObject({
          ok: false,
          reason: expect.stringContaining("path rejected"),
        });
      }
      expect(request).not.toHaveBeenCalled();
    });
  });

  it("reads a mounted share but refuses to write into it", async () => {
    await withWorkspace(async (base) => {
      await mkdir(join(base.root, "shared-with-me", "trip"), { recursive: true });
      const request = vi.fn(
        async (incoming: CliRequestWithoutToken) => results[incoming.verb as keyof typeof results],
      );
      const ctx: ToolContext = { ...base, request };

      await expect(
        queryCollection(ctx, { collectionPath: "shared-with-me/trip" }),
      ).resolves.toEqual(results.collectionQuery);
      await expect(
        setRecordFields(ctx, {
          recordPath: "shared-with-me/trip/task.md",
          fields: { status: "done" },
        }),
      ).resolves.toMatchObject({
        ok: false,
        reason: expect.stringContaining("path rejected"),
      });
      await expect(
        createRecord(ctx, { collectionPath: "shared-with-me/trip", name: "task" }),
      ).resolves.toMatchObject({
        ok: false,
        reason: expect.stringContaining("path rejected"),
      });
      expect(request).toHaveBeenCalledOnce();
    });
  });
});

describe("desktop CLI button proxy", () => {
  it("maps dohc_press_button to the press verb, and refuses a mounted share before any request", async () => {
    await withWorkspace(async (base) => {
      await mkdir(join(base.root, "Billing"), { recursive: true });
      await mkdir(join(base.root, "shared-with-me", "trip"), { recursive: true });
      const pressed = {
        ok: true,
        run: "atc_1",
        outcome: null,
        error: null,
        waiting: null,
      } satisfies CliResultByVerb["automationPress"];
      const request = vi.fn(async (_request: CliRequestWithoutToken) => pressed);
      const ctx: ToolContext = { ...base, request };
      await expect(
        pressButton(ctx, {
          collectionPath: "Billing",
          button: "Send",
          recordId: "12",
          confirm: ["destination-dataset/sendInvoice"],
          requestId: "press-1",
        }),
      ).resolves.toEqual(pressed);
      expect(request).toHaveBeenCalledWith(
        expect.objectContaining({
          verb: "automationPress",
          args: {
            cwd: base.root,
            actor: "agent",
            collectionPath: "Billing",
            field: "Send",
            record: "12",
            confirm: ["destination-dataset/sendInvoice"],
            requestId: "press-1",
          },
        }),
      );
      await expect(
        pressButton(ctx, { collectionPath: "shared-with-me/trip", button: "Send", recordId: "12" }),
      ).resolves.toMatchObject({ ok: false, reason: expect.stringContaining("path rejected") });
      expect(request).toHaveBeenCalledTimes(1);
    });
  });
});
