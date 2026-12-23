import { createHash } from "node:crypto";
import { isAppBackendRuntimeError } from "@dohc/app-backend-runtime";
import {
  HTTP_HEADER_VALUE_PATTERN,
  MAX_HTTP_BODY_BYTES,
  MAX_HTTP_HEADER_VALUE_BYTES,
  MAX_HTTP_TOTAL_HEADER_BYTES,
  httpStepTargetLabel,
  type Automation,
  type AutomationHttpStep,
} from "@dohc/workspace-contracts/automations";
import {
  AUTOMATION_CHAIN_DEPTH_CAP,
  computeHttpStepApprovalDigest,
  computeLegacyHttpStepApprovalDigest,
  legacyWorkspaceSecretApprovalBindings,
  workspaceSecretApprovalBindings,
} from "@dohc/workspace-contracts/http-step-approvals";
import { changedSincePressed } from "./automationButtons";
import type { RunWrite, StoredRun, StoredStep } from "./automationRunStore";
import {
  datasetUndoDeletes,
  datasetCodeTable,
  datasetCodeOperation,
  datasetTableNamed,
  datasetStepsOf,
} from "./datasetAutomationPlan";
import { isDeepStrictEqual } from "node:util";
import type { JsonValue } from "@dohc/app-backend-runtime/automation";
import { isEngineStoreBusyRefusal, type AutomationClaim } from "@dohc/workspace-engine-client";
import type { ChangeAuthor } from "@dohc/workspace-contracts/engine";
import {
  parseCollectionAutomationId,
  codeFilesOf,
  codeStepOrdinals,
  codeRecordKey,
  definitionDigest,
  definitionHash,
  findOverflowError,
  findQueryOf,
  MAX_FOUND_RECORDS,
  runRecordOf,
  scheduleDueAt,
  stepsInOrder,
  type RunContext,
  type RunRecord,
  type RunClaim,
  type PlannedEffect,
} from "./automationPlan";
import { AutomationChatSessionWait, chatNeedsOf } from "./automationChat";
import {
  automationTargetPathProblem,
  checkAutomationReach,
  datasetFieldKey,
  personHoldsOperation,
  reachStepId,
  readsNoticeList,
  type ReachNoticeList,
  type ReachStep,
  type ReachRoster,
} from "./automationReach";
import {
  applyDocumentEffect,
  applyChatEffect,
  checkPlannedMessages,
  rebaseRun,
  groupChangedOutcome,
  groupMessage,
  newRun,
  noticeReachStep,
  readDocumentRecord,
  readsChats,
  DEADLINE_ERROR,
  LOST_COLLECTION_ERROR,
  RETIRED_DIRECT_MESSAGE_ERROR,
  RULES_CHANGED_ERROR,
  savedRunOf,
  type CollectionAutomationRunDependencies,
  type CollectionAutomationRunInput,
  type CollectionAutomationRunOutcome,
  type CollectionAutomationReads,
  type CollectionRecordWrites,
} from "./collectionAutomationRun";
import {
  applyDatasetEffect,
  ACCESS_NARROWED_ERROR,
  datasetRecordIdOf,
  datasetRunRecordOf,
  datasetStepEffects,
  findValueProblem,
  readDatasetRecord,
  readDatasetRecords,
  rowsOf,
  type DatasetAutomationRunDependencies,
  type DatasetRow,
} from "./datasetAutomationRun";
import { datasetRecordKey, type DatasetRecordId } from "./datasetAutomationPlan";
import { StepRecordChanged, type StepBackend, type StepReads } from "./automationStepRun";
import type { DatasetTable, DatasetOperation } from "@dohc/security-contract/dataset";
import { AutomationRunWait } from "./automationRunWait";
import { resolveAutomationInventory, type AutomationInventory } from "./automationInventory";
import type { AutomationTarget } from "./automationTargets";

export type RecordRunDependencies = Pick<
  CollectionAutomationRunDependencies,
  | "makeDurable"
  | "targets"
  | "evaluator"
  | "store"
  | "nowMs"
  | "personName"
  | "chat"
  | "postNotice"
  | "recipientVerdicts"
  | "readMessageBody"
  | "readCode"
  | "onUsageSuccess"
  | "beforeEffect"
  | "onRunEnded"
> &
  Partial<
    Pick<
      CollectionAutomationRunDependencies,
      | "withReads"
      | "withRecordWrites"
      | "collectionIdOf"
      | "collectionPathOf"
      | "isIndexReading"
      | "checkReach"
      | "localPersonId"
      | "checkPresser"
      | "authorizeDataset"
      | "isButtonField"
      | "httpWebhook"
      | "readHttpApprovals"
      | "serverSends"
    >
  > &
  Partial<Pick<DatasetAutomationRunDependencies, "withHost" | "cachedRoster">>;
export type RecordRunInput = Omit<CollectionAutomationRunInput, "claim"> & {
  claim: Pick<AutomationClaim, "automationId" | "claimId" | "run" | "depth" | "createdAtMs">;
};
export interface RecordReads {
  document(path: string, id: string): Promise<RunRecord | null>;
  dataset(
    path: string,
    operation: DatasetOperation,
    table: DatasetTable,
    id: DatasetRecordId,
  ): Promise<DatasetRow | null>;
  remember(path: string, row: DatasetRow, table: DatasetTable): RunRecord;
}
export interface RunSource {
  kind: "document" | "dataset";
  datasetId?: string;
  personId: string | null;
  writeAuthorId: string | null;
  engineClaim: AutomationClaim | null;
  decode(
    inventory: AutomationInventory,
    readable: ReadonlySet<string>,
    resuming: boolean,
  ): RunClaim | { outcome: CollectionAutomationRunOutcome };
  reads(
    access: RecordReads,
    inventory: AutomationInventory,
    readable: ReadonlySet<string>,
  ): Pick<StepReads, "trigger">;
}
const failed = (error: string): CollectionAutomationRunOutcome => ({
  kind: "failed",
  error,
  timedOut: false,
});
// The largest page a generated read operation returns (packages/security-contract/src/datasetOperations.ts).
const DATASET_FIND_PAGE = 100;
const DOCUMENT_READ_CONCURRENCY = 8;

function savedHttpHeadersAndBodyMatchDeclaration(
  effect: Extract<PlannedEffect, { kind: "http" }>,
  step: AutomationHttpStep,
): boolean {
  if (effect.headers.length !== step.headers.length) return false;
  let headerBytes = 0;
  for (let index = 0; index < step.headers.length; index += 1) {
    const expected = step.headers[index]!;
    const actual = effect.headers[index]!;
    if (actual.name !== expected.name) return false;
    if (!HTTP_HEADER_VALUE_PATTERN.test(actual.value)) return false;
    const valueBytes = Buffer.byteLength(actual.value, "utf8");
    if (valueBytes > MAX_HTTP_HEADER_VALUE_BYTES) return false;
    headerBytes += Buffer.byteLength(actual.name, "utf8") + valueBytes;
    if (headerBytes > MAX_HTTP_TOTAL_HEADER_BYTES) return false;
    if (expected.value.kind !== "formula" && actual.value !== String(expected.value.value)) {
      return false;
    }
  }
  if (step.body === null) return effect.body === null;
  if (effect.body === null) return false;
  return Buffer.byteLength(effect.body, "utf8") <= MAX_HTTP_BODY_BYTES;
}

function refetches(automation: Automation, ordinal: number): boolean {
  const entry = stepsInOrder(automation).find((step) => step.ordinal === ordinal);
  return entry?.step.kind === "http" && entry.step.method === "GET";
}

export async function prepareRecordBackend(
  deps: RecordRunDependencies,
  input: RecordRunInput,
  source: RunSource,
): Promise<
  | { outcome: CollectionAutomationRunOutcome }
  | {
      backend: StepBackend;
      ctx: RunContext;
      state: StoredRun;
      resuming: boolean;
      lastRoster: () => RecordRunInput["roster"];
      noticeList: () => ReachNoticeList | null;
    }
> {
  const { automation, collection, claim, signal, roster } = input;
  const sourcePath = () => {
    const id = parseCollectionAutomationId(claim.automationId)?.collectionId ?? null;
    return id === null
      ? null
      : (deps.collectionPathOf?.(id) ?? (id === source.datasetId ? collection.path : null));
  };
  const checkSourceMoved = () => {
    const path = sourcePath();
    if (path !== null && path !== collection.path)
      throw new AutomationRunWait("The automation's Collection moved.", "moved");
  };
  try {
    await deps.checkPresser?.();
  } catch (error) {
    if (error instanceof AutomationRunWait) throw error;
    return { outcome: failed(error instanceof Error ? error.message : String(error)) };
  }
  const saved = await savedRunOf(deps.store, claim, automation);
  if ("outcome" in saved) return { outcome: saved.outcome };
  const current = saved.current;
  if (
    source.kind === "document" &&
    automation.when.kind === "button" &&
    current === null &&
    !(await deps.isButtonField!(collection.path, automation.when.field))
  ) {
    return { outcome: failed(changedSincePressed(automation.when.field)) };
  }
  const chat = readsChats(automation)
    ? await deps.chat.directory(roster, chatNeedsOf([automation]))
    : null;
  if (readsChats(automation) && chat === null)
    return { outcome: { kind: "wait", reason: "engine" } };
  if (source.engineClaim !== null) {
    const changed = groupChangedOutcome(automation, source.engineClaim, chat, current !== null);
    if (changed !== null) return { outcome: changed };
  }
  // Check availability before interpreting a missing dataset identity as a deletion.
  if (
    source.kind === "dataset" ||
    current?.steps.some((step) => step.destinations?.some((target) => target.rules !== null))
  ) {
    if ((await deps.withHost?.(() => true)) !== true)
      return { outcome: { kind: "wait", reason: "engine" } };
  }
  const located = structuredClone(automation);
  let moved = false;
  if (current !== null) {
    const result = rebaseRun(
      current,
      (id) => deps.collectionPathOf?.(id) ?? (id === source.datasetId ? collection.path : null),
    );
    if (result.lost) return { outcome: failed(LOST_COLLECTION_ERROR) };
    moved = result.moved;
    for (const { ordinal, step } of stepsInOrder(located)) {
      if (
        (step.kind === "find" || step.kind === "add-record" || step.kind === "invoke") &&
        current.steps.some((saved) => saved.ordinal === ordinal)
      ) {
        step.collection =
          current.steps.find((saved) => saved.ordinal === ordinal)?.destinations?.[0]?.path ??
          step.collection;
      }
    }
  }
  let inventory: AutomationInventory;
  try {
    inventory = await resolveAutomationInventory(
      located,
      collection.path,
      deps.targets,
      chat,
      deps.serverSends,
    );
  } catch (error) {
    if (error instanceof AutomationRunWait) throw error;
    return { outcome: failed(error instanceof Error ? error.message : String(error)) };
  }
  const origin = inventory.targets.get(collection.path)!;
  if (origin.kind !== source.kind) return { outcome: failed(RULES_CHANGED_ERROR) };
  const sourceRules =
    origin.kind === "dataset"
      ? {
          datasetId: origin.approved.datasetId,
          revision: origin.approved.revision,
          revisionSha256: origin.approved.revisionSha256,
        }
      : null;
  if (
    source.kind === "dataset" &&
    (origin.kind !== "dataset" || origin.approved.datasetId !== source.datasetId)
  )
    return { outcome: failed(RULES_CHANGED_ERROR) };
  const resolves = async (...rules: NonNullable<StoredRun["rules"]>[]) => {
    if (rules.length === 0) return true;
    const result = await deps.withHost?.((host) => rules.every((rule) => host.resolves(rule)));
    if (result == null) throw new AutomationRunWait("The dataset host is unavailable.");
    return result;
  };
  if (
    current !== null &&
    (current.rules === null
      ? sourceRules !== null
      : sourceRules === null || current.rules.datasetId !== sourceRules.datasetId)
  )
    return { outcome: failed(RULES_CHANGED_ERROR) };
  if (current !== null) {
    const savedRules = [
      ...(current.rules === null ? [] : [current.rules]),
      ...current.steps.flatMap((step) => [
        ...(step.destinations ?? []).flatMap((target) =>
          target.rules === null ? [] : [target.rules],
        ),
        ...step.effects.flatMap((effect) => ("rules" in effect ? [effect.rules] : [])),
      ]),
    ];
    if (!(await resolves(...savedRules))) return { outcome: failed(RULES_CHANGED_ERROR) };
  }
  const readable = new Set<string>();
  if (!input.ownerStarted)
    inventory.reach = inventory.reach.filter((step) => step.kind !== "personal");
  // Existing messages need no new permission. Unsent saved messages check
  // their own reach against the current roster immediately before sending.
  if (current !== null)
    inventory.reach = inventory.reach.filter(
      (step) => step.kind !== "post" && step.kind !== "notify" && step.kind !== "personal",
    );
  const verdicts = checkAutomationReach(roster, {
    id: automation.id,
    collection,
    codeFiles: codeFilesOf(automation, collection.path),
    steps: inventory.reach,
  });
  if (await deps.checkReach?.(inventory.reach, roster, true))
    return { outcome: { kind: "wait", reason: "held" } };
  for (const [index, verdict] of verdicts.entries()) {
    const step = inventory.reach[index]!;
    if (step.kind === "dataset-field") {
      if (verdict.allowed)
        readable.add(datasetFieldKey(step.datasetId, step.tableId, step.field.fieldId));
    } else if (!verdict.allowed) return { outcome: failed(verdict.reason) };
  }
  const visible = current === null ? readable : new Set(current.readableFields ?? []);
  const decoded = source.decode(inventory, visible, current !== null);
  if ("outcome" in decoded) return decoded;
  const runClaim = decoded;
  const personId = source.personId;
  const state = current ?? {
    ...newRun(claim, automation, definitionHash(automation) + "-" + claim.run, deps.nowMs()),
    rules: sourceRules,
    readableFields: [...visible],
  };
  let message: RunContext["message"] = null;
  if (source.engineClaim?.change.kind === "message") {
    const got = await groupMessage(deps, source.engineClaim, automation, chat);
    if ("outcome" in got) return got;
    message = got.message;
  }
  const ctx: RunContext = {
    automation,
    claim: runClaim,
    chat,
    message,
    person: personId === null ? null : { id: personId, name: deps.personName(personId) },
    nowMs: scheduleDueAt(runClaim) ?? claim.createdAtMs,
    key: { claimId: claim.claimId, hash: state.keySeed },
    ...(origin.kind === "dataset" && !origin.generated ? { recordKeys: ["id"] } : {}),
  };
  // Record history names the automation as it was called when it ran, and opens this run.
  const author: ChangeAuthor = {
    kind: "automation",
    automationId: claim.automationId,
    depth: claim.depth + 1,
    ...(source.writeAuthorId === null ? {} : { onBehalfOf: source.writeAuthorId }),
    run: { claimId: claim.claimId, automationName: automation.name },
  };
  const ordered = new Map(stepsInOrder(automation).map(({ ordinal, step }) => [ordinal, step]));
  const pathOf = (ordinal: number) => inventory.destinations.get(ordinal) ?? collection.path;
  const association = (path: string) => {
    const target = inventory.targets.get(path)!;
    return {
      path,
      rules:
        target.kind === "dataset"
          ? {
              datasetId: target.approved.datasetId,
              revision: target.approved.revision,
              revisionSha256: target.approved.revisionSha256,
            }
          : null,
    };
  };
  const codeOrdinals = codeStepOrdinals(automation);
  type CodeTarget = {
    ordinal: number;
    collection: string;
    table?: string;
    tableId?: string;
    recordPath?: string;
    action: "add" | "change";
    fields: readonly string[];
    fieldIds?: readonly string[];
    operationId?: string;
  };
  const codeReach = new Map<string, { ordinal: number; reach: ReachStep }>();
  let recordReadable = visible;
  const loadCodeTarget = async (path: string) => {
    const problem = automationTargetPathProblem(path);
    if (problem !== null) throw new Error(problem);
    if (inventory.targets.has(path)) return inventory.targets.get(path)!;
    const target = await deps.targets.resolve(path);
    if (target.kind === "problem") {
      if (target.code === "host-unavailable") throw new AutomationRunWait(target.problem);
      throw new Error(target.problem);
    }
    inventory.targets.set(path, target);
    if (target.kind === "dataset") {
      const rules = {
        definition: target.approved.definition,
        generated: target.generated,
        sourceCollection: collection.path,
      };
      inventory.datasets.set(path, { rules, steps: datasetStepsOf(automation, rules) });
    }
    return target;
  };
  const codeTable = (
    target: Extract<AutomationTarget, { kind: "dataset" }>,
    request: CodeTarget,
  ) => {
    const definition = target.approved.definition;
    const table =
      request.tableId !== undefined
        ? definition.tables.find((table) => table.tableId === request.tableId)
        : request.table !== undefined
          ? datasetTableNamed(definition, request.table)
          : request.collection === collection.path
            ? datasetCodeTable(automation, definition)
            : datasetTableNamed(definition, null);
    if (table === undefined)
      throw new Error(
        request.table !== undefined
          ? `${request.collection} has no table named ${request.table}. Check the table name in step ${request.ordinal + 1}.`
          : request.tableId !== undefined
            ? RULES_CHANGED_ERROR
            : `The code in step ${request.ordinal + 1} changes records in ${request.collection}. Name its table when the Collection has several tables.`,
      );
    return table;
  };
  const presserHoldsCodeOperations = async (
    currentRoster: ReachRoster,
    steps: readonly Extract<ReachStep, { kind: "dataset-operation" }>[],
  ) => {
    if (automation.when.kind !== "button") return true;
    for (const step of steps) {
      if (deps.authorizeDataset === undefined) {
        if (!personHoldsOperation(currentRoster, source.personId, step, deps.localPersonId?.()))
          return false;
      } else {
        try {
          await deps.authorizeDataset(step.datasetId, step.operation.operationId);
        } catch (error) {
          if (error instanceof AutomationRunWait) throw error;
          return false;
        }
      }
    }
    return true;
  };
  const authorizeCode = async (requests: readonly CodeTarget[]) => {
    const authorized = new Map<
      CodeTarget,
      { table: DatasetTable; operation: DatasetOperation; reader?: DatasetOperation }
    >();
    if (requests.length === 0) return authorized;
    const currentRoster = (await deps.cachedRoster?.()) ?? roster;
    if (currentRoster.kind === "unknown")
      throw new AutomationRunWait("The workspace roster is unavailable.", "roster");
    const checkedReach = new Map<string, { ordinal: number; reach: ReachStep }>();
    const addReach = (ordinal: number, reach: ReachStep) =>
      checkedReach.set(JSON.stringify([ordinal, reachStepId(reach, 0)]), { ordinal, reach });
    const grantsByPath = new Map<
      string,
      Extract<AutomationTarget, { kind: "dataset" }>["grants"]
    >();
    const fieldsRead: string[] = [];
    const problems: string[] = [];
    for (const request of requests) {
      const pathReach: ReachStep = {
        kind: "change-records",
        collection: { path: request.collection, name: request.collection.split("/").at(-1)! },
        identity: JSON.stringify(["code", request.ordinal, request.collection]),
      };
      const [pathVerdict] = checkAutomationReach(currentRoster, {
        id: automation.id,
        collection,
        codeFiles: codeFilesOf(automation, collection.path),
        steps: [pathReach],
      });
      let target: Exclude<AutomationTarget, { kind: "problem" }>;
      try {
        target = await loadCodeTarget(request.collection);
      } catch (error) {
        addReach(request.ordinal, pathReach);
        if (error instanceof AutomationRunWait) throw error;
        problems.push(
          pathVerdict!.allowed
            ? `The code in step ${request.ordinal + 1} changes records in ${request.collection}. ${error instanceof Error ? error.message : String(error)}`
            : "This automation cannot use the requested Collection or fields.",
        );
        continue;
      }
      if (target.kind === "document") {
        addReach(request.ordinal, pathReach);
        if (!pathVerdict!.allowed) continue;
        if (request.table !== undefined || request.tableId !== undefined)
          problems.push("Only a dataset Collection has named tables.");
        const missing =
          target.fields === null
            ? undefined
            : request.fields.find((field) => !target.fields!.has(field));
        if (missing !== undefined)
          problems.push(
            `The code in step ${request.ordinal + 1} sets ${missing}, which is not a field in ${target.collection.name}.`,
          );
        continue;
      }
      const grants =
        grantsByPath.get(request.collection) ??
        (await deps.withHost?.((host) => host.dataGrants(target.approved.datasetId)));
      if (grants == null) throw new AutomationRunWait("The dataset host is unavailable.");
      grantsByPath.set(request.collection, grants);
      try {
        if (!target.generated)
          throw new Error(
            `The code in step ${request.ordinal + 1} changes records in ${request.collection}. Its operations were written or changed outside dohc, so only an action can change its records. Run one with an invoke step.`,
          );
        const table = codeTable(target, request);
        const names =
          request.fieldIds === undefined
            ? request.fields
            : request.fieldIds.map(
                (id) =>
                  table.fields.find((field) => field.fieldId === id && field.type !== "button")
                    ?.name,
              );
        if (names.some((name) => name === undefined)) throw new Error(RULES_CHANGED_ERROR);
        const fields = names as readonly string[];
        const missing = fields.find(
          (name) => !table.fields.some((field) => field.name === name && field.type !== "button"),
        );
        if (missing !== undefined)
          throw new Error(
            `The code in step ${request.ordinal + 1} sets ${missing}, which is not a field in ${table.name}.`,
          );
        const operations: DatasetOperation[] = [];
        for (const kind of request.action === "add"
          ? (["create"] as const)
          : (["edit", "read"] as const)) {
          const operation =
            kind !== "read" && request.operationId !== undefined
              ? target.approved.definition.operations.find(
                  (operation) =>
                    operation.operationId === request.operationId &&
                    operation.tableId === table.tableId &&
                    operation.kind === kind &&
                    request.fieldIds!.every((id) => operation.fieldIds.includes(id)),
                )
              : datasetCodeOperation(target.approved.definition, table, kind, fields);
          if (operation === undefined || "problem" in operation)
            throw new Error(
              operation === undefined
                ? RULES_CHANGED_ERROR
                : `The code in step ${request.ordinal + 1} changes records in ${table.name}. ${operation.problem}`,
            );
          operations.push(operation);
        }
        authorized.set(request, {
          table,
          operation: operations[0]!,
          ...(operations[1] === undefined ? {} : { reader: operations[1] }),
        });
        for (const operation of operations)
          addReach(request.ordinal, {
            kind: "dataset-operation",
            collection: target.collection,
            datasetId: target.approved.datasetId,
            operations: target.approved.definition.operations,
            grants,
            operation,
          });
        for (const operation of operations)
          if (operation.kind === "read") {
            fieldsRead.push(
              ...operation.fieldIds.map((fieldId) =>
                datasetFieldKey(target.approved.datasetId, table.tableId, fieldId),
              ),
            );
          }
      } catch (error) {
        // Schema errors disclose nothing until every editor can use the destination's operations.
        const schema = target.approved.definition.operations.map(
          (operation): Extract<ReachStep, { kind: "dataset-operation" }> => ({
            kind: "dataset-operation",
            collection: target.collection,
            datasetId: target.approved.datasetId,
            operations: target.approved.definition.operations,
            grants,
            operation,
          }),
        );
        const allowed =
          schema.length > 0 &&
          checkAutomationReach(currentRoster, {
            id: automation.id,
            collection,
            codeFiles: codeFilesOf(automation, collection.path),
            steps: schema,
          }).every((verdict) => verdict.allowed) &&
          (await presserHoldsCodeOperations(currentRoster, schema));
        if (allowed) for (const reach of schema) addReach(request.ordinal, reach);
        else
          addReach(request.ordinal, {
            kind: "unavailable",
            reason: "This automation cannot use the requested Collection or fields.",
            identity: pathReach.identity,
          });
        problems.push(error instanceof Error ? error.message : String(error));
      }
    }
    const checks = [...checkedReach.values()];
    const verdicts = checkAutomationReach(currentRoster, {
      id: automation.id,
      collection,
      codeFiles: codeFilesOf(automation, collection.path),
      steps: checks.map(({ reach }) => reach),
    });
    const staticIds = new Set(inventory.reach.map(reachStepId));
    const recipients = checks.flatMap(({ ordinal, reach }, index) => {
      if (
        reach.kind !== "change-records" &&
        reach.kind !== "unavailable" &&
        (reach.kind !== "dataset-operation" || staticIds.has(reachStepId(reach, index)))
      )
        return [];
      const verdict = verdicts[index]!;
      const operation =
        reach.kind === "dataset-operation" ? (reach.operation as DatasetOperation) : null;
      return [
        {
          step: ordinal,
          id: reach.kind === "change-records" ? reach.collection.path : reachStepId(reach, index),
          name:
            reach.kind === "unavailable"
              ? "Requested Collection"
              : !verdict.allowed || operation === null
                ? reach.collection.name
                : `${reach.collection.name}: ${operation.label}`,
          action:
            verdict.allowed && operation?.kind === "read" ? ("find" as const) : ("change" as const),
          reach: verdict.allowed
            ? verdict
            : {
                ...verdict,
                reason: "This automation cannot use the requested Collection or fields.",
              },
        },
      ];
    });
    const kept =
      recipients.length === 0
        ? []
        : await deps.recipientVerdicts({
            automationId: claim.automationId,
            definitionHash: definitionHash(automation),
            recipients,
          });
    for (const [key, entry] of checkedReach) codeReach.set(key, entry);
    for (const [index, { ordinal, reach }] of checks.entries()) {
      const verdict = verdicts[index]!;
      if (!verdict.allowed)
        throw new Error(
          `The code in step ${ordinal + 1} changes records. This automation cannot use the requested Collection or fields.`,
        );
      if (
        reach.kind === "dataset-operation" &&
        !(await presserHoldsCodeOperations(currentRoster, [reach]))
      )
        throw new Error("The person who pressed this button cannot use its destination operation.");
    }
    if (kept.includes("held"))
      throw new AutomationRunWait("The automation is waiting for an editor.", "held");
    if (problems.length > 0) throw new Error(problems[0]);
    for (const field of fieldsRead)
      if (!recordReadable.has(field)) {
        if (recordReadable === visible) recordReadable = new Set(visible);
        recordReadable.add(field);
      }
    return authorized;
  };
  const savedCodeTargets = (step: StoredRun["steps"][number]): CodeTarget[] =>
    !codeOrdinals.has(step.ordinal)
      ? []
      : step.effects.flatMap((effect): CodeTarget[] => {
          if (effect.kind === "add")
            return [
              {
                ordinal: step.ordinal,
                collection: effect.collectionPath,
                action: "add",
                fields: effect.fields.map(({ field }) => field),
              },
            ];
          if (effect.kind === "set")
            return [
              {
                ordinal: step.ordinal,
                collection: effect.target.collectionPath,
                action: "change",
                fields: effect.fields.map(({ field }) => field),
              },
            ];
          if (effect.kind === "dataset-edit" || effect.kind === "dataset-create")
            return [
              {
                ordinal: step.ordinal,
                collection: effect.collectionPath ?? collection.path,
                action: effect.kind === "dataset-create" ? "add" : "change",
                tableId: effect.tableId,
                operationId: effect.operationId,
                fields: (effect.kind === "dataset-create" ? effect.values : effect.fields).map(
                  ({ field }) => field,
                ),
                fieldIds: (effect.kind === "dataset-create" ? effect.values : effect.fields).map(
                  ({ fieldId }) => fieldId,
                ),
              },
            ];
          return [];
        });
  for (const step of state.steps) {
    for (const target of step.destinations ?? []) await loadCodeTarget(target.path);
  }
  // A saved field keeps its identity even when a new table changes implicit table selection.
  const resumeReach: Extract<ReachStep, { kind: "dataset-field" }>[] = [];
  if (current !== null)
    for (const target of inventory.targets.values()) {
      if (target.kind !== "dataset") continue;
      for (const table of target.approved.definition.tables)
        for (const field of table.fields) {
          const key = datasetFieldKey(target.approved.datasetId, table.tableId, field.fieldId);
          if (field.type === "button" || readable.has(key) || !visible.has(key)) continue;
          const reach: Extract<ReachStep, { kind: "dataset-field" }> = {
            kind: "dataset-field",
            collection: target.collection,
            datasetId: target.approved.datasetId,
            tableId: table.tableId,
            grants: target.grants,
            field: { fieldId: field.fieldId, name: field.name },
            reads: target.approved.definition.operations.filter(
              (operation) =>
                operation.kind === "read" &&
                operation.tableId === table.tableId &&
                operation.fieldIds.includes(field.fieldId),
            ),
          };
          resumeReach.push(reach);
        }
    }
  checkAutomationReach(roster, {
    id: automation.id,
    collection,
    codeFiles: codeFilesOf(automation, collection.path),
    steps: resumeReach,
  }).forEach((verdict, index) => {
    const step = resumeReach[index]!;
    if (verdict.allowed)
      readable.add(datasetFieldKey(step.datasetId, step.tableId, step.field.fieldId));
  });
  inventory.reach.push(...resumeReach);
  await authorizeCode(state.steps.flatMap(savedCodeTargets));
  if (current?.readableFields?.some((field) => !readable.has(field)))
    return { outcome: failed(ACCESS_NARROWED_ERROR) };
  for (const step of state.steps) {
    for (const target of step.destinations ?? []) {
      if (!inventory.targets.has(target.path)) return { outcome: failed(RULES_CHANGED_ERROR) };
      const rules = association(target.path).rules;
      if (
        target.rules === null
          ? rules !== null
          : rules === null || rules.datasetId !== target.rules.datasetId
      ) {
        return { outcome: failed(RULES_CHANGED_ERROR) };
      }
    }
  }
  if (moved) await deps.store.save(state);
  const checkLocations = () => {
    const path = sourcePath();
    if (path === null && deps.isIndexReading?.())
      throw new AutomationRunWait("The automation's Collection moved.", "moved");
    if (source.kind === "document" && path === null)
      throw new Error("This automation's Collection is gone.");
    if (path !== collection.path)
      throw new AutomationRunWait("The automation's Collection moved.", "moved");
    for (const target of state.collections)
      if (
        (deps.collectionPathOf?.(target.collectionId) ??
          (target.collectionId === source.datasetId ? collection.path : null)) !== target.path
      )
        throw new AutomationRunWait("A Collection moved while this run was active.", "moved");
  };
  // Who is there as last read, for the check before a planned message goes.
  let lastRoster = roster;
  // Refresh grants and descriptor associations before reads and effects. Metadata stays local to this attempt.
  const checkNow = async (recordVerdicts = false) => {
    try {
      await deps.checkPresser?.();
      checkLocations();
      const currentRoster = (await deps.cachedRoster?.()) ?? roster;
      if (currentRoster.kind === "unknown")
        throw new AutomationRunWait("The workspace roster is unavailable.", "roster");
      lastRoster = currentRoster;
      const allReach = [...inventory.reach, ...[...codeReach.values()].map(({ reach }) => reach)];
      const steps =
        inventory.datasets.size === 0
          ? allReach
          : await deps.withHost?.((host) => {
              const grants = new Map<string, ReturnType<typeof host.dataGrants>>();
              for (const [path, target] of inventory.targets) {
                if (target.kind !== "dataset") continue;
                if (!host.resolves(association(path).rules!)) throw new Error(RULES_CHANGED_ERROR);
                grants.set(target.approved.datasetId, host.dataGrants(target.approved.datasetId));
              }
              return allReach.map((step): ReachStep =>
                step.kind === "dataset-operation" || step.kind === "dataset-field"
                  ? { ...step, grants: grants.get(step.datasetId)! }
                  : step.kind === "notify" && step.list
                    ? { ...step, list: { ...step.list, grants: grants.get(step.list.datasetId)! } }
                    : step,
              );
            });
      if (steps == null && inventory.datasets.size > 0)
        throw new AutomationRunWait("The dataset host is unavailable.");
      const fresh = { reach: steps ?? allReach };
      const checks = checkAutomationReach(currentRoster, {
        id: automation.id,
        collection,
        codeFiles: codeFilesOf(automation, collection.path),
        steps: fresh.reach,
      });
      if (
        recordVerdicts &&
        (await deps.checkReach?.(fresh.reach.slice(0, inventory.reach.length), currentRoster))
      )
        throw new AutomationRunWait("The automation is waiting for an editor.", "held");
      for (const [index, verdict] of checks.entries()) {
        const step = fresh.reach[index]!;
        if (
          !verdict.allowed &&
          (step.kind !== "dataset-field" ||
            visible.has(datasetFieldKey(step.datasetId, step.tableId, step.field.fieldId)))
        ) {
          throw new Error(
            index >= inventory.reach.length
              ? "This automation cannot use the requested Collection or fields."
              : verdict.reason,
          );
        }
      }
      checkLocations();
      return currentRoster;
    } catch (error) {
      checkLocations();
      throw error;
    }
  };
  // What a notice can say, with the list's grants as they are now. An archived
  // list keeps its grants, but nobody reads through them. A field an earlier
  // attempt read that the list's rules no longer have is not covered.
  let lastNoticeList = inventory.noticeList;
  const noticeListNow = async (): Promise<ReachNoticeList | null> => {
    const list = inventory.noticeList;
    if (list === null) return null;
    const grants = await deps.withHost?.((host) => {
      if (!host.resolves(sourceRules!)) throw new Error(RULES_CHANGED_ERROR);
      const current = host.dataGrants(list.datasetId);
      return host.active(list.datasetId) ? current : { ...current, grants: [] };
    });
    if (grants == null) throw new AutomationRunWait("The dataset host is unavailable.");
    const shown = new Set(
      list.tables.flatMap(({ tableId, fields }) =>
        fields.map(({ fieldId }) => datasetFieldKey(list.datasetId, tableId, fieldId)),
      ),
    );
    const known = state.readableFields?.every((field) => shown.has(field)) ?? false;
    lastNoticeList = {
      ...list,
      grants,
      beyond: list.beyond ?? (known ? null : "read more than it does now"),
    };
    return lastNoticeList;
  };
  const verifyTarget = async (path: string) => {
    const before = inventory.targets.get(path);
    if (before === undefined) throw new Error(RULES_CHANGED_ERROR);
    try {
      const fresh = await (deps.targets.validate
        ? deps.targets.validate(before)
        : deps.targets.resolve(path));
      if (fresh.kind === "problem") {
        if (fresh.code === "host-unavailable") throw new AutomationRunWait(fresh.problem);
        throw new Error(fresh.problem);
      }
      if (
        fresh.kind !== before.kind ||
        (fresh.kind === "dataset" &&
          before.kind === "dataset" &&
          (fresh.approved.datasetId !== before.approved.datasetId ||
            !(await resolves(before.approved))))
      )
        throw new Error(RULES_CHANGED_ERROR);
    } catch (error) {
      if (path === collection.path) checkSourceMoved();
      throw error;
    }
  };
  let engineWriteAttempted = false;
  const documentDeps = {
    ...deps,
    withRecordWrites:
      deps.withRecordWrites === undefined
        ? undefined
        : <T>(writeSignal: AbortSignal, work: (writes: CollectionRecordWrites) => Promise<T>) =>
            deps.withRecordWrites!(writeSignal, (writes) =>
              work({
                setFields: async (input) => {
                  try {
                    const result = await writes.setFields(input);
                    if (
                      Object.keys(result.replaced).length > 0 ||
                      Object.keys(result.sharedFileUpdates ?? {}).length > 0
                    )
                      engineWriteAttempted = true;
                    return result;
                  } catch (error) {
                    engineWriteAttempted = true;
                    throw error;
                  }
                },
                create: (input) => {
                  engineWriteAttempted = true;
                  return writes.create(input);
                },
              }),
            ),
  };
  const backend: StepBackend = {
    needsDurability: () => engineWriteAttempted,
    madeDurable: () => {
      engineWriteAttempted = false;
    },
    async step(work) {
      const stepRoster = await checkNow(true);
      const listBefore = await noticeListNow();
      // Marks the notices whose person could read the list through its
      // operations both before the step read it and once the text was written.
      const markRead = async (effects: StoredStep["effects"]): Promise<StoredStep["effects"]> => {
        if (listBefore === null) return effects;
        const readBefore = (effect: StoredStep["effects"][number]) =>
          effect.kind === "notice" &&
          readsNoticeList(stepRoster, effect.notice.recipientUserId, listBefore);
        if (!effects.some(readBefore)) return effects;
        const listAfter = (await noticeListNow())!;
        const rosterAfter = (await deps.cachedRoster?.()) ?? roster;
        // Fails before the text is saved, so the owner sees it and Try again
        // writes it anew. A wait would last until a share or automation changes.
        if (rosterAfter.kind === "unknown")
          throw new Error("dohc could not check who this workspace is shared with.");
        lastRoster = rosterAfter;
        return effects.map((effect) =>
          effect.kind === "notice" &&
          readBefore(effect) &&
          readsNoticeList(rosterAfter, effect.notice.recipientUserId, listAfter)
            ? { ...effect, readInList: true as const }
            : effect,
        );
      };
      const priorCodeReach = new Map(codeReach);
      const priorReadable = recordReadable;
      let codeOperations = new Map<
        CodeTarget,
        { table: DatasetTable; operation: DatasetOperation; reader?: DatasetOperation }
      >();
      const checked = new Set<string>();
      const ensure = async (path: string) => {
        if (!checked.has(path)) {
          await verifyTarget(path);
          checked.add(path);
        }
      };
      const versions = new Map<string, { id: DatasetRecordId; version: number }>();
      const snapshots = new Map<string, RunRecord>();
      const remember = (path: string, row: DatasetRow, table: DatasetTable) => {
        const target = inventory.targets.get(path)!;
        if (target.kind !== "dataset") throw new Error(RULES_CHANGED_ERROR);
        const record = datasetRunRecordOf(row, target.approved.datasetId, table, recordReadable);
        if (versions.has(record.path) && versions.get(record.path)!.version !== row.version)
          throw new StepRecordChanged();
        versions.set(record.path, { id: row.id, version: row.version });
        const prior = snapshots.get(record.path);
        if (prior !== undefined) {
          Object.assign(prior.values, record.values);
          return prior;
        }
        snapshots.set(record.path, record);
        return record;
      };
      const call = async (path: string, operationId: string, value: JsonValue) => {
        await checkNow();
        await ensure(path);
        const target = inventory.targets.get(path)!;
        if (target.kind !== "dataset") throw new Error(RULES_CHANGED_ERROR);
        const authorizeOperation = await deps.authorizeDataset?.(
          target.approved.datasetId,
          operationId,
        );
        const result = await deps.withHost?.((host) => {
          const rules = association(path).rules!;
          if (!host.resolves(rules)) throw new Error(RULES_CHANGED_ERROR);
          return host.invoke(
            host.context({
              automationId: claim.automationId,
              claimId: claim.claimId,
              depth: claim.depth + 1,
              person: source.writeAuthorId,
              authorizeOperation,
            }),
            { ...rules, operationId, input: value, idempotencyKey: "automation-read", signal },
          );
        });
        if (result == null) throw new AutomationRunWait("The dataset host is unavailable.");
        return result;
      };
      const execute = async (reads: CollectionAutomationReads | null) => {
        checkLocations();
        const document = async (path: string, id: string) => {
          await ensure(path);
          const key = JSON.stringify([path, id]);
          if (snapshots.has(key)) return snapshots.get(key)!;
          const found =
            reads === null
              ? await deps.withReads?.(async (reader) => ({
                  record: await readDocumentRecord(reader, path, id),
                }))
              : { record: await readDocumentRecord(reads, path, id) };
          if (found == null) throw new AutomationRunWait("The workspace engine is unavailable.");
          const record = found.record;
          if (record !== null) snapshots.set(key, record);
          return record;
        };
        const documents = async (path: string, ids: readonly string[]) => {
          const loaded = new Map<string, RunRecord>();
          if (ids.length === 0) return loaded;
          await ensure(path);
          const uncached: string[] = [];
          const seen = new Set<string>();
          for (const id of ids) {
            if (seen.has(id)) continue;
            seen.add(id);
            const cached = snapshots.get(JSON.stringify([path, id]));
            if (cached !== undefined) loaded.set(id, cached);
            else uncached.push(id);
          }
          if (uncached.length === 0) return loaded;
          const loadBatch = async (reader: CollectionAutomationReads) => {
            let next = 0;
            let firstError: { index: number; error: unknown } | null = null;
            const recordError = (index: number, error: unknown) => {
              if (firstError === null || index < firstError.index) firstError = { index, error };
            };
            const workers = Array.from(
              { length: Math.min(DOCUMENT_READ_CONCURRENCY, uncached.length) },
              async () => {
                while (next < uncached.length && firstError === null && !signal.aborted) {
                  const index = next++;
                  const id = uncached[index]!;
                  try {
                    const record = await readDocumentRecord(reader, path, id);
                    if (record !== null) {
                      snapshots.set(JSON.stringify([path, id]), record);
                      loaded.set(id, record);
                    }
                  } catch (error) {
                    recordError(index, error);
                  }
                }
              },
            );
            await Promise.all(workers);
            if (firstError !== null) throw (firstError as { index: number; error: unknown }).error;
            if (signal.aborted) throw new Error(DEADLINE_ERROR);
            return true as const;
          };
          const finished =
            reads === null ? await deps.withReads?.(loadBatch) : await loadBatch(reads);
          if (finished == null) throw new AutomationRunWait("The workspace engine is unavailable.");
          return loaded;
        };
        try {
          return await work({
            ...source.reads(
              {
                document,
                remember,
                dataset: (path, operation, table, id) =>
                  readDatasetRecord((op, value) => call(path, op, value), operation, table, id),
              },
              inventory,
              visible,
            ),
            async codeRecords(changes, { record }) {
              const requests: CodeTarget[] = [];
              const changed = new Map<
                string,
                { request: CodeTarget; table: DatasetTable; id: DatasetRecordId; keys: string[] }
              >();
              for (const change of changes) {
                const request = { ...change, fields: Object.keys(change.fields) };
                let target: Exclude<AutomationTarget, { kind: "problem" }>;
                let table: DatasetTable;
                try {
                  target = await loadCodeTarget(change.collection);
                  if (target.kind === "dataset") table = codeTable(target, request);
                } catch {
                  requests.push(request);
                  continue;
                }
                if (target.kind === "document" || change.action === "add") {
                  requests.push(request);
                  continue;
                }
                const id =
                  change.id === null ? (record?.key ?? null) : datasetRecordIdOf(table!, change.id);
                if (id === null) {
                  requests.push(request);
                  continue;
                }
                const key = datasetRecordKey(target.approved.datasetId, table!.tableId, id);
                const entry = changed.get(key) ?? {
                  request: { ...request, tableId: table!.tableId, recordPath: key },
                  table: table!,
                  id,
                  keys: new Array<string>(),
                };
                entry.request.fields = [...new Set([...entry.request.fields, ...request.fields])];
                if (change.id !== null)
                  entry.keys.push(codeRecordKey(change.collection, change.id, change.table));
                changed.set(key, entry);
              }
              codeOperations = await authorizeCode([
                ...requests,
                ...[...changed.values()].map(({ request }) => request),
              ]);
              await checkNow();
              const records = new Map<string, RunRecord>();
              // Check every returned destination before reading the first requested record.
              for (const change of changes) await ensure(change.collection);
              const documentByCollection = new Map<string, Array<{ id: string; key: string }>>();
              for (const change of changes) {
                const target = inventory.targets.get(change.collection)!;
                if (
                  target.kind === "document" &&
                  change.action === "change" &&
                  change.id !== null
                ) {
                  const key = codeRecordKey(change.collection, change.id, change.table);
                  const list = documentByCollection.get(change.collection) ?? [];
                  list.push({ id: change.id, key });
                  documentByCollection.set(change.collection, list);
                }
              }
              for (const [collectionPath, entries] of documentByCollection) {
                const loaded = await documents(
                  collectionPath,
                  entries.map((entry) => entry.id),
                );
                for (const { id, key } of entries) {
                  const found = loaded.get(id);
                  if (found !== undefined) records.set(key, found);
                }
              }
              const datasetGroups = new Map<
                string,
                {
                  collection: string;
                  reader: DatasetOperation;
                  table: DatasetTable;
                  entries: Array<{ id: DatasetRecordId; keys: string[] }>;
                }
              >();
              for (const [key, { request, table, id, keys }] of changed) {
                const target = inventory.targets.get(request.collection)!;
                if (target.kind !== "dataset") throw new Error(RULES_CHANGED_ERROR);
                const reader = codeOperations.get(request)!.reader!;
                const snapshot = snapshots.get(key);
                if (
                  snapshot !== undefined &&
                  !request.fields.some((field) => !Object.hasOwn(snapshot.values, field))
                ) {
                  for (const recordKey of keys) records.set(recordKey, snapshot);
                  continue;
                }
                const groupKey = JSON.stringify([
                  request.collection,
                  table.tableId,
                  reader.operationId,
                ]);
                const group = datasetGroups.get(groupKey) ?? {
                  collection: request.collection,
                  reader,
                  table,
                  entries: [],
                };
                group.entries.push({ id, keys });
                datasetGroups.set(groupKey, group);
              }
              for (const group of datasetGroups.values()) {
                const rows = await readDatasetRecords(
                  (op, value) => call(group.collection, op, value),
                  group.reader,
                  group.table,
                  group.entries.map((entry) => entry.id),
                );
                for (const { id, keys } of group.entries) {
                  const row = rows.get(id);
                  if (row === undefined) continue;
                  const snapshot = remember(group.collection, row, group.table);
                  for (const recordKey of keys) records.set(recordKey, snapshot);
                }
              }
              return { records };
            },
            async bound(ordinal, refs) {
              if (refs.length === 0) return [];
              const path = pathOf(ordinal);
              const target = inventory.targets.get(path)!;
              if (target.kind === "document") {
                const loaded = await documents(
                  path,
                  refs.map((ref) => ref.id),
                );
                const records: RunRecord[] = [];
                for (const ref of refs) {
                  const record = loaded.get(ref.id);
                  if (record !== undefined) records.push(record);
                }
                return records;
              }
              const steps = inventory.datasets.get(path)!.steps;
              const own = steps.steps.get(ordinal)!;
              const reader =
                own.operation.kind === "read" ? own.operation : steps.rereads.get(ordinal);
              for (const ref of refs) {
                if (
                  ref.key === undefined ||
                  ref.path !==
                    datasetRecordKey(target.approved.datasetId, own.table.tableId, ref.key)
                )
                  throw new Error(RULES_CHANGED_ERROR);
              }
              const records: RunRecord[] = [];
              if (reader === undefined) {
                for (const ref of refs) {
                  const created = state.applied
                    .flatMap((entry) => (entry.ordinal === ordinal ? entry.writes : []))
                    .find(
                      (write) => write.kind === "dataset-created" && write.recordId === ref.key,
                    );
                  if (created?.kind === "dataset-created")
                    versions.set(ref.path, { id: ref.key!, version: created.version });
                  records.push({ ...ref, values: {} });
                }
                return records;
              }
              const rows = await readDatasetRecords(
                (op, value) => call(path, op, value),
                reader,
                own.table,
                refs.map((ref) => ref.key!),
              );
              for (const ref of refs) {
                const row = rows.get(ref.key!);
                if (row !== undefined) records.push(remember(path, row, own.table));
              }
              return records;
            },
            findValues(ordinal) {
              const path = pathOf(ordinal);
              const dataset = inventory.datasets.get(path);
              if (dataset !== undefined)
                return (dataset.steps.finds.get(ordinal) ?? []).map((filter) => filter.value);
              const step = ordered.get(ordinal)!;
              const query =
                step.kind === "find"
                  ? findQueryOf(step.condition)
                  : { problem: "Not a Find step." };
              if ("problem" in query) throw new Error(query.problem);
              return query.match === "all" ? [] : [query.value];
            },
            async find(ordinal, values) {
              const path = pathOf(ordinal);
              await ensure(path);
              const dataset = inventory.datasets.get(path);
              if (dataset === undefined) {
                const step = ordered.get(ordinal)!;
                const query =
                  step.kind === "find"
                    ? findQueryOf(step.condition)
                    : { problem: "Not a Find step." };
                if ("problem" in query) return query;
                if (reads === null)
                  throw new AutomationRunWait("The workspace engine is unavailable.");
                const result = await reads.queryCollectionRecords({
                  collectionPath: path,
                  limit: MAX_FOUND_RECORDS,
                  ...(query.match === "all"
                    ? {}
                    : {
                        filter: {
                          field: query.field,
                          operator: query.operator,
                          value: values[0] ?? null,
                        },
                      }),
                });
                return result.nextCursor !== null
                  ? { problem: findOverflowError(ordinal) }
                  : result.records.map((found) => {
                      const record = runRecordOf(found),
                        key = JSON.stringify([path, record.id]);
                      const previous = snapshots.get(key);
                      if (
                        previous !== undefined &&
                        !isDeepStrictEqual(previous.values, record.values)
                      )
                        throw new StepRecordChanged();
                      snapshots.set(key, record);
                      return record;
                    });
              }
              const { operation, table } = dataset.steps.steps.get(ordinal)!;
              const filters = (dataset.steps.finds.get(ordinal) ?? []).map((filter, index) => {
                const field = table.fields.find((field) => field.name === filter.field)!;
                const value = values[index] ?? null;
                const problem =
                  filter.value.kind === "formula" ? findValueProblem(ordinal, field, value) : null;
                if (problem !== null) throw new Error(problem);
                return { fieldId: field.fieldId, value };
              });
              // Generated read operations return at most 100 rows a page, so a Find reads
              // pages from one dataset revision. A revision that moves reads the step again.
              const rows: DatasetRow[] = [];
              let after: JsonValue | undefined;
              let revision: number | undefined;
              for (;;) {
                let result;
                try {
                  result = await call(path, operation.operationId, {
                    limit: DATASET_FIND_PAGE,
                    filters,
                    ...(after === undefined ? {} : { after }),
                  });
                } catch (error) {
                  const formulas = (dataset.steps.finds.get(ordinal) ?? []).filter(
                    (filter) => filter.value.kind === "formula",
                  );
                  if (
                    !isAppBackendRuntimeError(error) ||
                    error.refusal.code !== "invalid_input" ||
                    formulas.length === 0
                  )
                    throw error;
                  const names = new Intl.ListFormat("en", { type: "conjunction" }).format(
                    formulas.map((filter) => filter.field),
                  );
                  return {
                    problem: `The Find in step ${ordinal + 1} compares ${names} with a value this Collection does not accept.`,
                  };
                }
                if (revision !== undefined && result.revision !== revision)
                  throw new StepRecordChanged();
                revision = result.revision;
                rows.push(...rowsOf(result));
                const page = result.result;
                const next =
                  page !== null && typeof page === "object" && !Array.isArray(page)
                    ? (page.nextCursor ?? null)
                    : null;
                if (next === null) break;
                if (rows.length >= MAX_FOUND_RECORDS)
                  return { problem: findOverflowError(ordinal) };
                after = next;
              }
              if (rows.length > MAX_FOUND_RECORDS) return { problem: findOverflowError(ordinal) };
              return rows.map((row) => remember(path, row, table));
            },
            async effects(ordinal, planned) {
              const convert = (planned: readonly PlannedEffect[], path: string) => {
                const dataset = inventory.datasets.get(path);
                if (dataset === undefined && codeOrdinals.has(ordinal)) return [...planned];
                if (dataset === undefined)
                  return planned.map((effect) =>
                    effect.kind === "set"
                      ? { ...effect, target: { ...effect.target, collectionPath: path } }
                      : effect.kind === "add"
                        ? { ...effect, collectionPath: path }
                        : effect,
                  );
                const target = inventory.targets.get(path) as Extract<
                  AutomationTarget,
                  { kind: "dataset" }
                >;
                const effects = datasetStepEffects(
                  ordinal,
                  planned,
                  dataset.steps,
                  codeOrdinals.has(ordinal)
                    ? (effect) => {
                        const selected = [...codeOperations].find(
                          ([request]) =>
                            request.collection === path &&
                            request.action === (effect.kind === "add" ? "add" : "change") &&
                            (effect.kind === "set"
                              ? request.recordPath === effect.target.path
                              : request.table === effect.table &&
                                request.fields.length === effect.fields.length &&
                                effect.fields.every(({ field }) => request.fields.includes(field))),
                        );
                        if (selected === undefined) throw new Error(RULES_CHANGED_ERROR);
                        return selected[1];
                      }
                    : null,
                  association(path).rules!,
                  versions,
                  path,
                  (tableId) =>
                    datasetUndoDeletes(
                      roster,
                      collection,
                      dataset.rules.definition,
                      tableId,
                      target.grants,
                      codeFilesOf(automation, collection.path),
                    ).map((operation) => operation.operationId),
                );
                return "problem" in effects
                  ? effects
                  : effects.map((effect) =>
                      effect.kind === "dataset-edit" || effect.kind === "dataset-create"
                        ? { ...effect, collectionPath: path }
                        : effect,
                    );
              };
              if (!codeOrdinals.has(ordinal)) {
                const converted = convert(planned, pathOf(ordinal));
                return "problem" in converted ? converted : await markRead(converted);
              }
              const effects: StoredRun["steps"][number]["effects"] = [];
              for (const effect of planned) {
                const path =
                  effect.kind === "set"
                    ? effect.target.collectionPath
                    : effect.kind === "add"
                      ? effect.collectionPath
                      : collection.path;
                const converted = convert([effect], path);
                if ("problem" in converted) return converted;
                effects.push(...converted);
              }
              return effects;
            },
            destinations: (ordinal) =>
              codeOrdinals.has(ordinal)
                ? [
                    ...new Set(
                      [...codeReach.values()]
                        .filter((entry) => entry.ordinal === ordinal)
                        .flatMap(({ reach }) =>
                          "collection" in reach ? [reach.collection.path] : [],
                        ),
                    ),
                  ].map(association)
                : [association(pathOf(ordinal))],
          });
        } catch (error) {
          if (error instanceof StepRecordChanged) {
            codeReach.clear();
            for (const [key, reach] of priorCodeReach) codeReach.set(key, reach);
            recordReadable = priorReadable;
            return "changed" as const;
          }
          throw error;
        }
      };
      if (
        !deps.withReads ||
        ![...inventory.targets.values()].some((target) => target.kind === "document")
      )
        return execute(null);
      const result = await deps.withReads(async (reads) => ({ value: await execute(reads) }));
      if (result === null) throw new AutomationRunWait("The workspace engine is unavailable.");
      return result.value;
    },
    collectionsOf: (step) =>
      [
        ...new Set([
          ...(step.destinations ?? []).map(({ path }) => path),
          ...step.effects.flatMap((effect) =>
            effect.kind === "set"
              ? [effect.target.collectionPath]
              : effect.kind === "add"
                ? [effect.collectionPath]
                : [],
          ),
        ]),
      ].flatMap((path) => {
        const target = inventory.targets.get(path);
        const collectionId =
          target?.kind === "dataset"
            ? target.approved.datasetId
            : (deps.collectionIdOf?.(path) ?? null);
        return collectionId === null ? [] : [{ collectionId, path }];
      }),
    added(run, ordinal) {
      const writes = run.applied
        .filter((entry) => entry.ordinal === ordinal)
        .flatMap((entry) => entry.writes);
      const created = writes.find(
        (write) => write.kind === "created" || write.kind === "dataset-created",
      );
      if (created?.kind === "created") return { id: created.recordId, path: created.path };
      if (created?.kind === "dataset-created")
        return {
          id: String(created.recordId),
          key: created.recordId,
          path: datasetRecordKey(created.rules.datasetId, created.tableId, created.recordId),
        };
      return null;
    },
    isWriteAction(effect) {
      const dataset = [...inventory.datasets.values()].find(
        ({ rules }) => rules.definition.datasetId === effect.rules.datasetId,
      );
      return (
        dataset?.rules.definition.operations.find(
          (operation) => operation.operationId === effect.operationId,
        )?.readOnly === false
      );
    },
    async fetchAllowed(ordinal, file, sha256) {
      const collectionId =
        parseCollectionAutomationId(claim.automationId)?.collectionId ??
        source.datasetId ??
        deps.collectionIdOf?.(collection.path) ??
        null;
      const ordered = stepsInOrder(automation);
      const fetch = ordered.find((entry) => entry.ordinal === ordinal)?.step;
      if (collectionId === null || fetch?.kind !== "http" || !deps.readHttpApprovals)
        return "unavailable";
      const files = new Set(
        ordered.flatMap(({ step }) => (step.kind === "run-file" ? [step.file] : [])),
      );
      const codeFileHashes: Array<{ file: string; sha256: string }> = [];
      for (const name of files) {
        const read = await deps.readCode(`${collection.path}/${name}`);
        if (read === null || read.truncated) return "unavailable";
        const hash = createHash("sha256").update(read.text).digest("hex");
        if (name === file && hash !== sha256) return "unavailable";
        codeFileHashes.push({ file: name, sha256: hash });
      }
      const approvals = await deps.readHttpApprovals();
      const approvalDigest =
        approvals === null
          ? null
          : computeHttpStepApprovalDigest({
              collectionId,
              collectionPath: collection.path,
              automationId: automation.id,
              step: fetch,
              secretBindings: workspaceSecretApprovalBindings(approvals.secrets),
            });
      if (approvals === null || approvalDigest === null) return "unavailable";
      if (approvals.approved.has(approvalDigest)) return "approved";
      const legacyDigest = computeLegacyHttpStepApprovalDigest({
        collectionId,
        collectionPath: collection.path,
        automationId: automation.id,
        stepOrdinal: ordinal,
        step: fetch,
        definitionDigest: definitionDigest(automation),
        codeFileHashes,
        secretBindings: legacyWorkspaceSecretApprovalBindings(approvals.secrets),
      });
      if (legacyDigest !== null && approvals.approved.has(legacyDigest)) return "approved";
      await deps.checkReach?.(
        [{ kind: "http", target: httpStepTargetLabel(fetch), stepOrdinal: ordinal }],
        roster,
      );
      return "unapproved";
    },
    async apply(run, effect, place, chat) {
      if (
        current !== null &&
        (effect.kind === "message" || effect.kind === "wake") &&
        (await deps.chat.hasMessage(effect.messageId))
      ) {
        return [
          {
            kind: "message",
            messageId: effect.messageId,
            name: effect.kind === "message" ? effect.name : "your agent",
          },
        ];
      }
      // Keep the receipt for a message already sent. A saved plan may
      // predate the origin check, so check again before sending a new wake.
      if (effect.kind === "wake-skipped" || (effect.kind === "wake" && !input.ownerStarted))
        return [{ kind: "wake-skipped" }];
      if (effect.kind === "message" && effect.to.kind === "direct-message") {
        return { outcome: failed(RETIRED_DIRECT_MESSAGE_ERROR) };
      }
      if (
        effect.kind === "http" &&
        place.mode !== "fresh" &&
        !refetches(automation, place.ordinal)
      ) {
        return {
          outcome: failed(
            `dohc stopped while sending the webhook in step ${place.ordinal + 1}. The request may have reached its destination, so dohc did not send it again. Check the destination before choosing Try again.`,
          ),
        };
      }
      let currentRoster: Exclude<ReachRoster, { kind: "unknown" }> | null = null;
      const datasetEffect =
        effect.kind === "dataset-edit" ||
        effect.kind === "dataset-create" ||
        effect.kind === "dataset-action";
      const effectPath =
        effect.kind === "set"
          ? effect.target.collectionPath
          : "collectionPath" in effect
            ? (effect.collectionPath ?? pathOf(place.ordinal))
            : pathOf(place.ordinal);
      try {
        await authorizeCode(savedCodeTargets({ ordinal: place.ordinal, effects: [effect] }));
        currentRoster =
          !datasetEffect || deps.authorizeDataset === undefined ? await checkNow() : null;
        await verifyTarget(effectPath);
      } catch (error) {
        if (effect.kind !== "http") throw error;
        if (isEngineStoreBusyRefusal(error)) {
          return { outcome: { kind: "wait", reason: "busy" }, httpRefusedBeforeSend: true };
        }
        if (error instanceof AutomationRunWait) {
          return { outcome: { kind: "wait", reason: error.reason }, httpRefusedBeforeSend: true };
        }
        if (error instanceof AutomationChatSessionWait) {
          return { outcome: { kind: "wait", reason: "session" }, httpRefusedBeforeSend: true };
        }
        throw error;
      }
      if (
        effect.kind === "dataset-edit" ||
        effect.kind === "dataset-create" ||
        effect.kind === "dataset-action"
      ) {
        const path = effectPath;
        const dataset = inventory.datasets.get(path)!;
        if (
          effect.rules.datasetId !== association(path).rules?.datasetId ||
          !(await resolves(effect.rules))
        )
          return { outcome: failed(RULES_CHANGED_ERROR) };
        const result = await deps.withHost?.((host) =>
          applyDatasetEffect(
            {
              dependencies: deps as DatasetAutomationRunDependencies,
              host:
                deps.authorizeDataset === undefined
                  ? host
                  : {
                      ...host,
                      invoke: async (context, invocation) => {
                        await checkNow();
                        const authorizeOperation = await deps.authorizeDataset!(
                          invocation.datasetId,
                          invocation.operationId,
                        );
                        return host.invoke(
                          host.context({ ...context, authorizeOperation }),
                          invocation,
                        );
                      },
                    },
              context: host.context({
                automationId: claim.automationId,
                claimId: claim.claimId,
                depth: claim.depth + 1,
                person: source.writeAuthorId,
              }),
              run,
              index: place.index,
              ordinal: place.ordinal,
              part: place.part,
              signal,
              datasetRules: dataset.rules,
              reader: dataset.steps.rereads.get(place.ordinal),
            },
            effect,
            automation,
          ),
        );
        return result ?? { outcome: { kind: "wait", reason: "engine" } };
      }
      if (effect.kind === "http") {
        if (claim.depth >= AUTOMATION_CHAIN_DEPTH_CAP) {
          return {
            outcome: failed(
              `This automation chain reached the maximum depth of ${AUTOMATION_CHAIN_DEPTH_CAP}, so dohc did not send the webhook in step ${place.ordinal + 1}.`,
            ),
            httpRefusedBeforeSend: true,
          };
        }
        const collectionId =
          parseCollectionAutomationId(claim.automationId)?.collectionId ??
          source.datasetId ??
          deps.collectionIdOf?.(collection.path) ??
          null;
        if (collectionId === null) {
          return {
            outcome: failed(
              `dohc could not identify this Collection before sending the webhook in step ${place.ordinal + 1}.`,
            ),
            httpRefusedBeforeSend: true,
          };
        }
        const orderedSteps = stepsInOrder(automation);
        const stepEntry = orderedSteps.find(({ ordinal }) => ordinal === place.ordinal);
        if (!stepEntry || stepEntry.step.kind !== "http") {
          return {
            outcome: failed(
              `Step ${place.ordinal + 1} is no longer an outbound webhook step in this automation.`,
            ),
            httpRefusedBeforeSend: true,
          };
        }
        const declaredStep = stepEntry.step;
        const expectedTargetLabel = httpStepTargetLabel(declaredStep);
        const expectedDefaultContentType =
          declaredStep.body?.kind === "json"
            ? "application/json"
            : declaredStep.body?.kind === "text"
              ? "text/plain; charset=utf-8"
              : null;
        if (
          effect.stepOrdinal !== place.ordinal ||
          effect.collectionPath !== collection.path ||
          effect.automationId !== automation.id ||
          effect.targetLabel !== expectedTargetLabel ||
          effect.defaultContentType !== expectedDefaultContentType ||
          !isDeepStrictEqual(effect.url, declaredStep.url) ||
          !isDeepStrictEqual(effect.secretHeaders, declaredStep.secretHeaders) ||
          !savedHttpHeadersAndBodyMatchDeclaration(effect, declaredStep)
        ) {
          return {
            outcome: failed(
              `The saved webhook request in step ${place.ordinal + 1} no longer matches the approved automation definition, so dohc did not send it.`,
            ),
            httpRefusedBeforeSend: true,
          };
        }
        const httpReachStep: ReachStep = {
          kind: "http",
          target: expectedTargetLabel,
          stepOrdinal: place.ordinal,
        };
        if (currentRoster !== null) {
          if (await deps.checkReach?.([httpReachStep], currentRoster)) {
            return { outcome: { kind: "wait", reason: "held" }, httpRefusedBeforeSend: true };
          }
          const [reach] = checkAutomationReach(currentRoster, {
            id: automation.id,
            collection,
            codeFiles: codeFilesOf(automation, collection.path),
            steps: [httpReachStep],
          });
          if (reach && !reach.allowed) {
            return { outcome: failed(reach.reason), httpRefusedBeforeSend: true };
          }
        }
        const stepByOrdinal = new Map(orderedSteps.map((entry) => [entry.ordinal, entry.step]));
        const executedCodeHashes = new Map<string, string>();
        for (const savedStep of run.steps) {
          const def = stepByOrdinal.get(savedStep.ordinal);
          if (def?.kind !== "run-file") continue;
          if (savedStep.codeFileSha256 === undefined) {
            return {
              outcome: failed(
                `dohc could not verify the executed revision of code file "${def.file}" before sending the webhook in step ${place.ordinal + 1}.`,
              ),
              httpRefusedBeforeSend: true,
            };
          }
          const previousHash = executedCodeHashes.get(def.file);
          if (previousHash !== undefined && previousHash !== savedStep.codeFileSha256) {
            return {
              outcome: failed(
                `Code file "${def.file}" changed during this run, so dohc did not send the webhook in step ${place.ordinal + 1}.`,
              ),
              httpRefusedBeforeSend: true,
            };
          }
          executedCodeHashes.set(def.file, savedStep.codeFileSha256);
        }
        const codeFileHashes: Array<{ file: string; sha256: string }> = [];
        const uniqueFiles = [
          ...new Set(
            orderedSteps.flatMap(({ step }) => (step.kind === "run-file" ? [step.file] : [])),
          ),
        ].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
        for (const file of uniqueFiles) {
          const read = await deps.readCode(`${collection.path}/${file}`);
          if (read === null || read.truncated) {
            return {
              outcome: failed(
                `dohc could not verify code file "${file}" before sending the webhook in step ${place.ordinal + 1}.`,
              ),
              httpRefusedBeforeSend: true,
            };
          }
          const currentHash = createHash("sha256").update(read.text).digest("hex");
          const executedHash = executedCodeHashes.get(file);
          if (executedHash !== undefined && executedHash !== currentHash) {
            return {
              outcome: failed(
                `Code file "${file}" changed after it ran, so dohc did not send the webhook in step ${place.ordinal + 1}.`,
              ),
              httpRefusedBeforeSend: true,
            };
          }
          codeFileHashes.push({ file, sha256: currentHash });
        }
        const digest = definitionDigest(automation);
        const approvals = deps.readHttpApprovals ? await deps.readHttpApprovals() : null;
        const approvalDigest =
          approvals === null
            ? null
            : computeHttpStepApprovalDigest({
                collectionId,
                collectionPath: collection.path,
                automationId: automation.id,
                step: declaredStep,
                secretBindings: workspaceSecretApprovalBindings(approvals.secrets),
              });
        if (approvals === null || approvalDigest === null) {
          return {
            outcome: failed(
              `dohc could not verify owner confirmation for the webhook in step ${place.ordinal + 1}. Check Settings or sync status and try again.`,
            ),
            httpRefusedBeforeSend: true,
          };
        }
        let matchedApprovalDigest: string | null = approvals.approved.has(approvalDigest)
          ? approvalDigest
          : null;
        if (matchedApprovalDigest === null && approvals.approved.size > 0) {
          const legacyDigest = computeLegacyHttpStepApprovalDigest({
            collectionId,
            collectionPath: collection.path,
            automationId: automation.id,
            stepOrdinal: place.ordinal,
            step: declaredStep,
            definitionDigest: digest,
            codeFileHashes,
            secretBindings: legacyWorkspaceSecretApprovalBindings(approvals.secrets),
          });
          if (legacyDigest !== null && approvals.approved.has(legacyDigest)) {
            matchedApprovalDigest = legacyDigest;
          }
        }
        if (matchedApprovalDigest === null) {
          return { outcome: { kind: "wait", reason: "held" }, httpRefusedBeforeSend: true };
        }
        if (!deps.httpWebhook) {
          return {
            outcome: failed("Outbound webhooks are not available for this workspace."),
            httpRefusedBeforeSend: true,
          };
        }
        const boundEffect: Extract<PlannedEffect, { kind: "http" }> = {
          kind: "http",
          deliveryId: effect.deliveryId,
          collectionPath: collection.path,
          automationId: automation.id,
          stepOrdinal: place.ordinal,
          targetLabel: expectedTargetLabel,
          url: declaredStep.url,
          headers: effect.headers.map((entry) => ({ name: entry.name, value: entry.value })),
          secretHeaders: declaredStep.secretHeaders,
          body: effect.body,
          defaultContentType: expectedDefaultContentType,
        };
        const readResponse = declaredStep.as !== null;
        const sent = await deps.httpWebhook.execute({
          collectionId,
          collectionPath: collection.path,
          automation,
          definitionDigest: digest,
          approvalDigest: matchedApprovalDigest,
          codeFileHashes,
          secrets: approvals.secrets ?? [],
          effect: boundEffect,
          method: declaredStep.method,
          readResponse,
          depth: claim.depth,
          signal,
        });
        if (!sent.ok) {
          if (declaredStep.method === "GET" && input.stopped.aborted) {
            return { outcome: { kind: "wait", reason: "stopped" } };
          }
          if (sent.waitReason !== undefined) {
            return {
              outcome: { kind: "wait", reason: sent.waitReason },
              ...(sent.beforeSend ? { httpRefusedBeforeSend: true as const } : {}),
            };
          }
          return {
            outcome: failed(sent.reason),
            ...(sent.beforeSend ? { httpRefusedBeforeSend: true as const } : {}),
          };
        }
        const httpSent: RunWrite = {
          kind: "http-sent",
          target: effect.targetLabel,
          status: sent.status,
          deliveryId: effect.deliveryId,
          ...(declaredStep.method === "GET" ? { method: "GET" as const } : {}),
          ...(readResponse ? { fetched: true as const } : {}),
        };
        if (!readResponse) return [httpSent];
        if (sent.response === undefined) {
          return {
            outcome: failed(
              `The website in step ${place.ordinal + 1} answered without the JSON this step saves.`,
            ),
          };
        }
        return { writes: [httpSent], response: sent.response, code: codeFileHashes };
      }
      if (effect.kind === "message" || effect.kind === "notice" || effect.kind === "wake") {
        const noticeList = effect.kind === "notice" ? await noticeListNow() : null;
        // A fresh step was just checked before its first effect. Access to a
        // list through operations is checked again as each notice goes.
        if (currentRoster !== null && (current !== null || noticeList !== null)) {
          const reach: ReachStep[] =
            effect.kind === "message"
              ? [
                  {
                    kind: "post",
                    group: { channelWireId: effect.channelWireId, name: effect.name },
                  },
                ]
              : effect.kind === "notice"
                ? [noticeReachStep(effect, noticeList)]
                : [
                    {
                      kind: "personal",
                      person: { userId: effect.person, name: deps.personName(effect.person) },
                    },
                  ];
          if (current !== null && (await deps.checkReach?.(reach, currentRoster)))
            return { outcome: { kind: "wait", reason: "held" } };
          const checked = await checkPlannedMessages(
            deps,
            {
              automationId: claim.automationId,
              automation,
              collection,
              roster: currentRoster,
              noticeList,
            },
            [{ ordinal: place.ordinal, effects: [effect] }],
            chat,
          );
          if ("outcome" in checked) return checked;
          chat = checked.chat;
          if (effect.kind === "wake") {
            const [reach] = checkAutomationReach(currentRoster, {
              id: automation.id,
              collection,
              codeFiles: codeFilesOf(automation, collection.path),
              steps: [
                {
                  kind: "personal",
                  person: { userId: effect.person, name: deps.personName(effect.person) },
                },
              ],
            });
            if (reach && !reach.allowed) return { outcome: failed(reach.reason) };
          }
        }
        if (effect.kind === "message") engineWriteAttempted = true;
        return applyChatEffect(
          deps,
          { run, signal, automationName: automation.name, depth: claim.depth + 1 },
          effect,
          noticeList,
        );
      }
      if (
        !deps.withRecordWrites ||
        !deps.withReads ||
        !deps.collectionPathOf ||
        !deps.collectionIdOf
      ) {
        throw new Error("The workspace engine is unavailable.");
      }
      return applyDocumentEffect(
        documentDeps as CollectionAutomationRunDependencies,
        {
          run,
          author,
          signal,
          ordinal: place.ordinal,
          automationName: automation.name,
          depth: claim.depth + 1,
        },
        effect,
        place.mode,
      );
    },
  };
  return {
    backend,
    ctx,
    state,
    resuming: current !== null,
    lastRoster: () => lastRoster,
    noticeList: () => lastNoticeList,
  };
}
