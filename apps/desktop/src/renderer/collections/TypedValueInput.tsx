import { Trash2 } from "lucide-react";
import { IconButton } from "../ui/controls";
import {
  AddButton,
  Problem,
  invalid,
  type Shown,
  inputClass,
  formulaClass,
  selectClass,
} from "./AutomationParts";
import type { AutomationValue } from "./automationSentence";

type InputKind = "text" | "number" | "boolean" | "empty" | "list" | "formula";
const INPUT_KIND_LABELS: Record<InputKind, string> = {
  text: "Text",
  number: "Number",
  boolean: "Yes or no",
  empty: "Empty",
  list: "List",
  formula: "Formula",
};
const INPUT_KIND_STARTS: Record<InputKind, AutomationValue> = {
  text: { kind: "literal", value: "" },
  number: { kind: "literal", value: "" },
  boolean: { kind: "literal", value: true },
  empty: { kind: "literal", value: null },
  list: { kind: "literal", value: [] },
  formula: { kind: "formula", expression: "" },
};

/** The kind a value is: a number being typed is text the row marks as a number. */
function inputKindOf(value: AutomationValue, number: boolean): InputKind {
  if (value.kind === "formula") return "formula";
  if (number || typeof value.value === "number") return "number";
  if (typeof value.value === "boolean") return "boolean";
  if (value.value === null) return "empty";
  return Array.isArray(value.value) ? "list" : "text";
}

export function TypedValueInput(props: {
  label: string;
  value: AutomationValue;
  number: boolean;
  problem: Shown;
  /** JSON values allow typed list items. Each item can only be a scalar. */
  mode?: "json" | "item";
  itemProblem?: (at: number) => Shown;
  numberItems?: boolean[];
  onChange: (value: AutomationValue, number: boolean, numberItems?: boolean[]) => void;
}) {
  const { value, mode } = props;
  const kind = inputKindOf(value, props.number);
  const literal = value.kind === "literal" ? value.value : null;
  const aria = invalid(props.problem);
  return (
    <div className="flex flex-col gap-1">
      <div className="flex gap-1">
        <select
          aria-label={`${props.label}, kind`}
          value={kind}
          onChange={(event) => {
            const next = event.target.value as InputKind;
            if (
              mode === "json" &&
              next === "formula" &&
              typeof literal === "string" &&
              kind === "text"
            ) {
              props.onChange({ kind: "formula", expression: literal }, false);
            } else if (mode === "json" && next === "text" && value.kind === "formula") {
              props.onChange({ kind: "literal", value: value.expression }, false);
            } else props.onChange(INPUT_KIND_STARTS[next], next === "number");
          }}
          className={`${selectClass} w-auto`}
        >
          {Object.entries(INPUT_KIND_LABELS)
            .filter(([option]) => mode !== "item" || (option !== "list" && option !== "formula"))
            .map(([option, label]) => (
              <option key={option} value={option}>
                {label}
              </option>
            ))}
        </select>
        {value.kind === "formula" ? (
          <input
            aria-label={mode === "json" ? props.label : `${props.label}, formula`}
            placeholder={mode === "json" ? "record.Title" : undefined}
            value={value.expression}
            spellCheck={false}
            onChange={(event) =>
              props.onChange({ kind: "formula", expression: event.target.value }, false)
            }
            className={formulaClass}
            {...aria}
          />
        ) : kind === "boolean" ? (
          <select
            aria-label={props.label}
            value={literal === true ? "true" : "false"}
            onChange={(event) =>
              props.onChange({ kind: "literal", value: event.target.value === "true" }, false)
            }
            className={selectClass}
            {...aria}
          >
            <option value="true">Yes</option>
            <option value="false">No</option>
          </select>
        ) : kind === "list" || kind === "empty" ? null : (
          <input
            aria-label={props.label}
            value={literal === null || Array.isArray(literal) ? "" : String(literal)}
            inputMode={kind === "number" ? "decimal" : undefined}
            spellCheck={false}
            onChange={(event) =>
              props.onChange({ kind: "literal", value: event.target.value }, kind === "number")
            }
            className={inputClass}
            {...aria}
          />
        )}
      </div>
      {kind === "list" ? (
        <ListInput
          label={props.label}
          items={Array.isArray(literal) ? literal : []}
          json={mode === "json"}
          itemProblem={props.itemProblem}
          numberItems={props.numberItems}
          onChange={(items, numberItems) =>
            props.onChange({ kind: "literal", value: items }, false, numberItems)
          }
        />
      ) : null}
      <Problem shown={props.problem} />
    </div>
  );
}

/** Action list edits are text. JSON items have their own scalar type. */
function ListInput(props: {
  label: string;
  items: ReadonlyArray<string | number | boolean | null>;
  json?: boolean;
  itemProblem?: (at: number) => Shown;
  numberItems?: boolean[];
  onChange: (items: Array<string | number | boolean | null>, numberItems?: boolean[]) => void;
}) {
  const { items } = props;
  const numbers = items.map(
    (item, index) => props.numberItems?.[index] ?? typeof item === "number",
  );
  return (
    <div role="group" aria-label={`${props.label}, list`} className="flex flex-col gap-1">
      {items.map((item, index) => (
        <div key={index} className="flex items-center gap-1">
          {props.json ? (
            <TypedValueInput
              mode="item"
              label={`${props.label}, item ${index + 1}`}
              value={{ kind: "literal", value: item }}
              number={numbers[index] ?? false}
              problem={props.itemProblem?.(index) ?? null}
              onChange={(value, number) => {
                if (value.kind === "literal" && !Array.isArray(value.value))
                  props.onChange(items.with(index, value.value), numbers.with(index, number));
              }}
            />
          ) : (
            <input
              aria-label={`${props.label}, item ${index + 1}`}
              value={item === null ? "" : String(item)}
              spellCheck={false}
              onChange={(event) =>
                props.onChange(items.map((old, at) => (at === index ? event.target.value : old)))
              }
              className={inputClass}
            />
          )}
          <IconButton
            aria-label={`Remove item ${index + 1} from ${props.label}`}
            title="Remove"
            onClick={() =>
              props.onChange(
                items.filter((_, at) => at !== index),
                props.numberItems?.filter((_, at) => at !== index),
              )
            }
          >
            <Trash2 size={13} aria-hidden />
          </IconButton>
        </div>
      ))}
      <AddButton
        className="self-start"
        onClick={() => props.onChange([...items, ""], props.numberItems)}
      >
        Add item
      </AddButton>
    </div>
  );
}
