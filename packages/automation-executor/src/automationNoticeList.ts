import type { AnyNode, Expression, Pattern } from "acorn";
import { automationTextParts, type Automation } from "@dohc/workspace-contracts/automations";
import type { DatasetDefinition, DatasetTable } from "@dohc/security-contract/dataset";
import { bindingsIn, formulasIn, parseFormula, stepsInOrder } from "./automationPlan";
import type { AutomationTarget } from "./automationTargets";
import type { DatasetSteps } from "./datasetAutomationPlan";
import type { ReachNoticeList } from "./automationReach";

// What a notice from a dataset list's automation can say (ADR 0012, ADR
// 0023). A notice carries what its formulas read, so someone who has the list
// only through its operations gets one only when those operations read all of
// it. This module answers "all of what"; `checkAutomationReach` answers
// whether one person reads it. Anything it cannot follow is `beyond` the list.

type DatasetTarget = Extract<AutomationTarget, { kind: "dataset" }>;

/**
 * The generated reads that show every record of `table` to someone who holds
 * them, with the fields each shows. One with a row filter shows some records
 * only. Each answers the record's id, whether or not it lists that field.
 */
export function readsOfEveryRecord(
  definition: DatasetDefinition,
  table: DatasetTable,
): Array<{ operationId: string; fieldIds: string[] }> {
  const key = table.fields.find(
    (field) => field.type !== "button" && field.sqlColumn === table.primaryKey,
  );
  return definition.operations
    .filter(
      (operation) =>
        operation.tableId === table.tableId &&
        operation.kind === "read" &&
        operation.readOnly &&
        (operation.access === "helper" || operation.access === "link") &&
        operation.rowFilter === undefined,
    )
    .map(({ operationId, fieldIds }) => ({
      operationId,
      fieldIds: [...fieldIds, ...(key ? [key.fieldId] : [])],
    }));
}

/** The list's own part of a notice: these tables, whole, through its plain reads. */
export function noticeListOf(
  target: DatasetTarget,
  tables: Iterable<DatasetTable>,
): Omit<ReachNoticeList, "beyond"> {
  const { definition } = target.approved;
  const once = new Map([...tables].map((table) => [table.tableId, table]));
  return {
    datasetId: definition.datasetId,
    collection: target.collection,
    grants: target.grants,
    tables: [...once.values()].map((table) => ({
      tableId: table.tableId,
      name: table.name,
      fields: table.fields
        .filter((field) => field.type !== "button")
        .map(({ fieldId, name }) => ({ fieldId, name })),
      reads: readsOfEveryRecord(definition, table),
    })),
  };
}

/** What every notice of `automation`, kept in the list at `source`, can say. */
export function automationNoticeList(
  automation: Automation,
  source: string,
  target: DatasetTarget,
  steps: DatasetSteps,
  destinations: ReadonlyMap<number, string>,
): ReachNoticeList {
  const list = noticeListOf(target, [
    ...(steps.trigger === null ? [] : [steps.trigger.table]),
    ...[...steps.steps.values()].map(({ table }) => table),
  ]);
  return { ...list, beyond: beyondList(automation, source, target, list.tables, destinations) };
}

function beyondList(
  automation: Automation,
  source: string,
  target: DatasetTarget,
  tables: ReachNoticeList["tables"],
  destinations: ReadonlyMap<number, string>,
): string | null {
  const { when } = automation;
  if (!target.generated) return "uses operations someone wrote";
  if (when.kind === "group-message") return "starts from a Group message";
  if (when.kind === "record-removed") return "starts when a record is removed";
  if (when.kind === "starts-matching") return "compares a record with what it was before";
  const ordered = stepsInOrder(automation);
  for (const { ordinal, step } of ordered) {
    if (step.kind === "run" || step.kind === "run-file") return "runs code";
    if (step.kind === "invoke") return "runs an action";
    if (step.kind === "http" && step.as !== null) return "reads a web response";
    const destination = destinations.get(ordinal);
    if (destination !== undefined && destination !== source) return "also uses another Collection";
  }
  if (tables.length === 0) return "reads no records";
  const formulas = [
    ...(when.kind === "field-changed" && when.to?.kind === "formula" ? [when.to.expression] : []),
    ...(automation.if === null ? [] : [automation.if]),
    ...ordered.flatMap(({ step }) =>
      "text" in step && automationTextParts(step.text) === null
        ? [null]
        : (formulasIn(step) ?? [null]),
    ),
  ];
  const names = new Set([
    ...FORMULA_NAMES,
    ...[...bindingsIn(automation).keys()].filter((name) => !RUN_NAMES.has(name)),
  ]);
  return formulas.every((formula) => formula !== null && readsOnly(formula, names))
    ? null
    : "has a formula that can read more than records";
}

// What the evaluator adds beside the records: who started the run, the
// Group message, and values from before the change.
const RUN_NAMES = new Set(["person", "message", "previous", "trigger"]);

// The record, the evaluator's helpers, and the built-ins that hold no other
// data. `Object` and `Function` are left out: both lead to code that runs
// outside this check.
const FORMULA_NAMES = [
  "record",
  ...["now", "today", "dateAdd", "dateBetween", "formatDate", "lower", "upper", "trim"],
  ...["contains", "join", "length", "sum", "min", "max", "round"],
  ...["undefined", "NaN", "Infinity", "Math", "Number", "String", "Boolean", "Array", "Date"],
  ...["JSON", "parseInt", "parseFloat", "isNaN", "isFinite"],
];

function readsOnly(formula: string, names: ReadonlySet<string>): boolean {
  const parsed = parseFormula(formula);
  return parsed !== null && follows(parsed, names);
}

// A property the formula names in its text. A computed one could be any, and
// `constructor` reaches the evaluator's own code.
function plainKey(key: AnyNode, computed: boolean): string | null {
  const name =
    !computed && key.type === "Identifier"
      ? key.name
      : key.type === "Literal" && (typeof key.value === "string" || typeof key.value === "number")
        ? String(key.value)
        : null;
  return name === null || name === "constructor" || name.startsWith("__") ? null : name;
}

/** Whether every name in the expression is one of `names`. A syntax this does not list is not followed. */
function follows(node: Expression, names: ReadonlySet<string>): boolean {
  const all = (nodes: ReadonlyArray<AnyNode | null>) =>
    nodes.every(
      (item) =>
        item === null ||
        follows((item.type === "SpreadElement" ? item.argument : item) as Expression, names),
    );
  switch (node.type) {
    case "Literal":
      return true;
    case "Identifier":
      return names.has(node.name);
    case "TemplateLiteral":
      return all(node.expressions);
    case "ArrayExpression":
      return all(node.elements);
    case "UnaryExpression":
      return follows(node.argument, names);
    case "ChainExpression":
    case "ParenthesizedExpression":
      return follows(node.expression, names);
    case "BinaryExpression":
    case "LogicalExpression":
      return all([node.left, node.right]);
    case "ConditionalExpression":
      return all([node.test, node.consequent, node.alternate]);
    case "ObjectExpression":
      return node.properties.every((property) =>
        property.type === "SpreadElement"
          ? follows(property.argument, names)
          : property.kind === "init" &&
            !property.method &&
            plainKey(property.key, property.computed) !== null &&
            follows(property.value, names),
      );
    case "MemberExpression": {
      const key = plainKey(node.property, node.computed);
      if (key === null || node.object.type === "Super") return false;
      return node.object.type === "Identifier" &&
        node.object.name === "trigger" &&
        !names.has("trigger")
        ? key === "record"
        : follows(node.object, names);
    }
    case "CallExpression":
    case "NewExpression":
      return node.callee.type !== "Super" && all([node.callee, ...node.arguments]);
    case "ArrowFunctionExpression": {
      const own = new Set(names);
      return (
        !node.async &&
        node.body.type !== "BlockStatement" &&
        node.params.every((param) => declares(param, own)) &&
        follows(node.body, own)
      );
    }
    default:
      return false;
  }
}

/** Adds the names a parameter declares to `names`, or answers false for one this does not follow. */
function declares(pattern: Pattern, names: Set<string>): boolean {
  switch (pattern.type) {
    case "Identifier":
      names.add(pattern.name);
      return true;
    case "RestElement":
      return declares(pattern.argument, names);
    case "AssignmentPattern":
      return follows(pattern.right, names) && declares(pattern.left, names);
    case "ArrayPattern":
      return pattern.elements.every((element) => element === null || declares(element, names));
    case "ObjectPattern":
      return pattern.properties.every((property) =>
        property.type === "RestElement"
          ? declares(property.argument, names)
          : plainKey(property.key, property.computed) !== null && declares(property.value, names),
      );
    default:
      return false;
  }
}
