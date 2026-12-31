import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import { createDevSources } from "../../apps/desktop/src/dev/devSources.ts";
import { openStagedExample } from "../../apps/desktop/src/testing/stagedExample.ts";

it("stages both sources, repeats a lost ticket response once and separates a visitor from a local hand", async () => {
  const { host, staged } = await openStagedExample({
    name: "when-we-can",
    personId: "host",
    capacityBytes: 8 * 1024 * 1024,
    lookupApproved: true,
  });
  const { signal } = new AbortController();
  async function approve(folder: string) {
    const appRoot = "when-we-can/" + folder;
    const { adapter } = createDevSources({ root: resolve(import.meta.dirname, ".."), appRoot });
    const { stageId, reviewDigest } = await staged.stage({
      appRoot,
      adapter,
      deferredWrites: [],
      signal,
    });
    const { publicationId, authorityRevision } = await staged.approve({
      stageId,
      reviewDigest,
      fromWindow: true,
      signal,
    });
    return (
      operation: string,
      input = {},
      visitor = false,
      idempotencyKey: string = randomUUID(),
    ) =>
      host.apps.request(
        publicationId,
        "invoke",
        { operation, input, idempotencyKey, authorityRevision },
        signal,
        false,
        visitor ? { user: null } : undefined,
      );
  }

  const desk = await approve("host");
  const guest = await approve("guest");
  await expect(desk("desk", { practice: true })).resolves.toMatchObject({
    result: { paths: [[0, 1, 2], [1, 2], [2]], slots: [1, 2, null] },
  });
  await expect(desk("desk")).resolves.toMatchObject({
    result: { stage: "draft", version: 1, hands: [] },
  });
  await expect(guest("desk")).rejects.toThrow(/not approved/);
  await expect(desk("desk", {}, true)).rejects.toThrow();
  await expect(guest("invitation", { ticket: null }, true)).resolves.toMatchObject({
    result: { stage: "waiting" },
  });
  await desk("openPlan", {
    version: 1,
    title: "Cinema",
    details: "At dusk",
    jobs: ["Projector", "Sheet"],
  });

  const ref = { id: 1, version: 0, edition: 1, ticket: null };
  const key = randomUUID();
  const first = () => guest("offer", { ...ref, nickname: "Local", choices: [0, 1] }, false, key);
  const {
    result: { ticket },
  } = (await first()) as { result: { ticket: string } };
  expect(ticket).toMatch(/^[a-f0-9]{16}$/);
  await expect(first()).resolves.toMatchObject({ replayed: true, result: { ticket } });
  await expect(guest("invitation", { ticket }, true)).rejects.toThrow();
  await expect(guest("invitation", { ticket: null }, true)).resolves.toMatchObject({
    result: { mine: null, local: false, covered: 1 },
  });
  await guest("offer", { ...ref, nickname: "Visitor", choices: [0] }, true);
  await expect(desk("desk")).resolves.toMatchObject({ result: { version: 4, slots: [2, 1] } });
  await desk("confirmPlan", { version: 4 });
  await expect(guest("invitation", { ticket }, false)).resolves.toMatchObject({
    result: { stage: "confirmed", mine: { assignment: 1 } },
  });
  await guest("withdraw", { ...ref, version: 1 }, true);
  await expect(guest("invitation", { ticket })).resolves.toMatchObject({
    result: { stage: "reopened", mine: { assignment: null } },
  });
}, 30000);
