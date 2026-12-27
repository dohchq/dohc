// Run from a dohc checkout with the app backend runtime built. See README.md.
import { asMinutes, clock, distance, repair, schedule, travel, type Trip } from "./app/planner";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test, type TestContext } from "vitest";
import { createDatasetHost } from "../../packages/app-backend-runtime/dist/dataset-host.mjs";
import { createDatasetJournal } from "../../packages/app-backend-runtime/dist/journal.mjs";
import { createDatasetSupervisor } from "../../packages/app-backend-runtime/dist/supervisor.mjs";
import { compileDatasetOperations } from "../../packages/app-backend-runtime/dist/dataset-compiler.mjs";
import {
  parseDatasetDefinition,
  parseAppDatasetReference,
  resolveAppDatasetReferenceBinding,
} from "../../packages/security-contract/src/dataset.ts";
import {
  describeDatasetRevision,
  operationSourceToApprove,
} from "../../packages/security-contract/src/datasetArtifacts.ts";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const descriptorPath = "wayfarer/list/dataset.json";
const definition = parseDatasetDefinition(JSON.parse(read("list/dataset.json")), {
  descriptorPath,
});
const schemaSql = read("list/schema.sql");
const operationSource = operationSourceToApprove(
  { definition, schemaSql, operationSource: read("list/operations.js") },
  null,
);
const revision = describeDatasetRevision({ definition, schemaSql, operationSource, revision: 1 });
const scope = { workspaceId: "home", datasetId: definition.datasetId };

async function wayfarer(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "dohc-wayfarer-"));
  const db = new DatabaseSync(":memory:");
  const transaction = <T,>(work: () => T) => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  };
  const journal = createDatasetJournal({ db, transaction });
  const supervisor = await createDatasetSupervisor({
    journal,
    directory: async () => directory,
    maintenanceStorage: { authorize() {}, account() {} },
  });
  t.onTestFinished(async () => {
    await supervisor.close();
    db.close();
    rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
  });
  const host = createDatasetHost({
    db,
    transaction,
    journal,
    supervisor,
    compileOperations: compileDatasetOperations,
    operationResources: () => ({ files: [], accountAndAttach() {} }),
    resolveAuthority(principalKey: string, request: { access: { appId?: string } }) {
      const caller = { kind: "owner", userId: principalKey };
      return { principalKey, caller, appId: request.access.appId };
    },
  });
  await host.activate("owner", {
    workspaceId: scope.workspaceId,
    revision,
    schemaSql,
    operationSource,
  });
  const appId = "app";
  const manifest = JSON.parse(read(appId + "/app.publish.json"));
  expect(manifest.dataset.datasetPath).toBe(descriptorPath);
  const binding = resolveAppDatasetReferenceBinding(
    parseAppDatasetReference(manifest.dataset),
    scope.datasetId,
    revision,
  );
  host.setBinding("owner", { ...scope, appId, binding });
  return async (operation: string, input: object = {}, idempotencyKey: string = randomUUID()) =>
    (
      await host.invoke("owner", {
        ...scope,
        revision: 1,
        revisionSha256: revision.revisionSha256,
        operationId: definition.operations.find((op) => op.name === operation)!.operationId,
        input,
        idempotencyKey,
        access: { kind: "app", appId },
      })
    ).result;
}

function sample() {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(schemaSql);
    const row = db.prepare("SELECT plan FROM trips").get()!;
    return JSON.parse(row.plan as string) as Trip;
  } finally {
    db.close();
  }
}

test("each sample day fits local appointment and visit windows", () => {
  const trip = sample();
  expect(trip.days).toHaveLength(3);
  for (const day of trip.days) {
    expect(schedule(day).flatMap((v) => v.issues)).toEqual([]);
  }
  expect(clock(asMinutes("13:15"))).toBe("13:15");
  expect(clock(1450)).toBe("00:10 +1");
});

test.each([
  { rain: true, start: 540 },
  { rain: false, start: 600 },
])("repair for %o keeps the tea ceremony and dinner without losing a stop", (scenario) => {
  const day = sample().days[0];
  const change = { ...day, ...scenario };
  const baseline = schedule(change);
  if (scenario.rain) expect(baseline[1].issues).toContain("In the rain");
  if (scenario.start === 600) expect(baseline[2].issues).toContain("15 min late");
  const next = repair(change)!;
  expect(next.stops.map((s) => s.id).sort()).toEqual(day.stops.map((s) => s.id).sort());
  expect(next.stops[1].id).toBe("kennin");
  const visits = schedule(next);
  expect(visits.flatMap((v) => v.issues)).toEqual([]);
  expect(visits.find((v) => v.stop.id === "temple")?.time).toBe(asMinutes("14:15"));
  expect(visits.filter((v) => v.stop.fixed).map((v) => [v.stop.id, v.time])).toEqual([
    ["tea", 720],
    ["dinner", 1080],
  ]);
  expect(next.stops.filter((s) => s.fixed)).toEqual(day.stops.filter((s) => s.fixed));
  expect(day).toEqual(sample().days[0]);
});

test("rain and a delay together leave too little check-in time, so the temple stays in Ideas", () => {
  const day = sample().days[0];
  const both = repair({ ...day, start: 600, rain: true })!;
  expect(both.ideas.map((s) => s.id)).toContain("temple");
  expect(schedule(both).flatMap((v) => v.issues)).toEqual([]);
  expect(both.stops.filter((s) => s.fixed)).toEqual(day.stops.filter((s) => s.fixed));
});

test("an impossible booking is surfaced, and closed stops remain available as ideas", () => {
  const day = sample().days[0];
  expect(repair({ ...day, start: 715 })).toBeNull();
  const stops = day.stops.map((s) => (s.id === "temple" ? { ...s, close: 540 } : s));
  const next = repair({ ...day, stops })!;
  expect(next.ideas.some((s) => s.id === "temple")).toBe(true);
  expect(schedule(next).flatMap((v) => v.issues)).toEqual([]);
});

test("transfer times are scoped to a pair and new places work away from Kyoto", () => {
  const [a, b, c] = sample().days[0].stops;
  expect(travel(a, b, false)).toMatchObject({ estimated: false, minutes: 30 });
  expect(travel(c, b, false)).toMatchObject({ estimated: true, mode: "Walk" });
  const rossio = { ...a, lat: 38.7138, lng: -9.1394, id: "rossio" };
  const se = { ...c, lat: 38.7098, lng: -9.1335, id: "se" };
  expect(distance(rossio, se)).toBeCloseTo(0.68, 1);
  expect(travel(rossio, se, false)).toMatchObject({ minutes: 15, mode: "Walk" });
  expect(travel(rossio, se, true).minutes).toBeGreaterThan(15);
});

test("draft, resume, apply and undo survive another reader and reject a stale write", async (t) => {
  const call = await wayfarer(t);
  const id = "kyoto";
  const draft = { index: 0, delay: 60, rain: true, replan: true };
  const initial = sample();
  const read = () => call("readTrips", { id });
  expect(await read()).toMatchObject({ version: 1, trip: initial, draft: null, canUndo: false });
  await call("saveTrip", { id, version: 1, draft });
  expect(await read()).toMatchObject({ version: 2, trip: initial, draft, canUndo: false });
  const amended = sample();
  amended.days[0] = repair({ ...amended.days[0], rain: true, start: 600 })!;
  const input = { id, version: 2, trip: amended };
  const key = randomUUID();
  await call("saveTrip", input, key);
  await call("saveTrip", input, key);
  await expect(call("saveTrip", input)).rejects.toMatchObject({ refusal: { code: "stale_trip" } });
  expect(await read()).toMatchObject({ version: 3, trip: amended, draft: null, canUndo: true });
  await call("saveTrip", { id, version: 3, undo: true });
  expect(await read()).toMatchObject({ version: 4, trip: initial, draft: null, canUndo: false });
});

test("a second trip is independent and bad data cannot overwrite it", async (t) => {
  const call = await wayfarer(t);
  const id = "lisbon";
  const trip = {
    name: "Lisbon",
    date: "2027-06-10",
    days: [
      {
        name: "Alfama",
        start: 540,
        rain: false,
        ideas: [],
        stops: [{ ...sample().days[0].stops[0], name: "Rossio", lat: 38.7138, lng: -9.1394 }],
      },
    ],
  };
  await call("saveTrip", { id, version: 0, trip });
  for (const invalid of [
    { ...trip, date: "2027-02-30" },
    { ...trip, days: [] },
    { ...trip, days: [...trip.days, ...trip.days] },
  ]) {
    await expect(call("saveTrip", { id, version: 1, trip: invalid })).rejects.toMatchObject({
      refusal: { code: "invalid_plan" },
    });
  }
  expect(await call("readTrips", { id })).toMatchObject({ id, version: 1, trip });
  expect(await call("readTrips", { id: "kyoto" })).toMatchObject({
    id: "kyoto",
    version: 1,
    trip: sample(),
  });
});
