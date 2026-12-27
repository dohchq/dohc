import { Info, Trash2 } from "lucide-react";
import {
  normalizeSecretAllowedHost,
  type WorkspaceSecretSummary,
  type WorkspaceSecretUsage,
} from "@dohc/workspace-contracts/workspace-secrets";
import type { SecretDraft } from "../settings/WorkspaceSecretsSettings";
import { IconButton } from "../ui/controls";
import {
  StatusLine,
  AddButton,
  Problem,
  invalid,
  type Shown,
  inputClass,
  formulaClass,
  selectClass,
} from "./AutomationParts";
import { literalText } from "./automationDraft";
import { TypedValueInput } from "./TypedValueInput";
import type { HttpStep, AutomationValue } from "./automationSentence";

const MAX_HEADERS = 16;

type JsonBody = Extract<HttpStep["body"], { kind: "json" }>;
type JsonField = JsonBody["fields"][number];
/** Numbers are text while being edited, including an unfinished "-" or "1.". */
type DraftField = JsonField & { number?: boolean; numberItems?: boolean[] };

export function jsonBodyOf(
  body: JsonBody,
  invalidNumber: (index: number, item?: number) => void,
): JsonBody {
  const fields = body.fields.map(
    ({ key, value, number, numberItems }: DraftField, index): JsonField => {
      if (value.kind === "formula") return { key, value };
      const parse = (text: string, item?: number) => {
        // Number("1.") would turn an unfinished decimal into a saved integer.
        try {
          const parsed: unknown = JSON.parse(text);
          if (typeof parsed === "number" && Number.isFinite(parsed)) return parsed;
        } catch {
          // Keep partial input as typed until it is a complete JSON number.
        }
        invalidNumber(index, item);
        return text;
      };
      const literal = value.value;
      if (Array.isArray(literal) && numberItems)
        return {
          key,
          value: {
            kind: "literal",
            value: literal.map((item, at) =>
              numberItems[at] && typeof item === "string" ? parse(item, at) : item,
            ),
          },
        };
      if (number && typeof literal === "string")
        return { key, value: { kind: "literal", value: parse(literal) } };
      return { key, value };
    },
  );
  return { kind: "json", fields };
}

function hostOf(url: string): string[] {
  try {
    const host = normalizeSecretAllowedHost(new URL(url).hostname);
    return host ? [host] : [];
  } catch {
    return [];
  }
}

function SimpleValueRow(props: {
  label: string;
  value: AutomationValue;
  onChange: (value: AutomationValue) => void;
}) {
  const isFormula = props.value.kind === "formula";
  const textValue =
    props.value.kind === "formula" ? props.value.expression : literalText(props.value);

  return (
    <div className="flex flex-col gap-1">
      <select
        aria-label={`${props.label}, kind`}
        value={isFormula ? "formula" : "text"}
        onChange={(event) => {
          if (event.target.value === "formula") {
            props.onChange({ kind: "formula", expression: textValue });
          } else {
            props.onChange({ kind: "literal", value: textValue });
          }
        }}
        className={selectClass}
      >
        <option value="text">Text</option>
        <option value="formula">Formula</option>
      </select>
      <input
        aria-label={props.label}
        value={textValue}
        spellCheck={false}
        placeholder={isFormula ? "record.Title" : "Value"}
        onChange={(event) =>
          props.onChange(
            isFormula
              ? { kind: "formula", expression: event.target.value }
              : { kind: "literal", value: event.target.value },
          )
        }
        className={isFormula ? formulaClass : inputClass}
      />
    </div>
  );
}

export function HttpStepEditor(props: {
  number: number;
  stepKey: number;
  step: HttpStep;
  secrets: readonly WorkspaceSecretSummary[] | null;
  secretsUnavailable: string | null;
  problem: (key: string) => Shown;
  onChange: (next: HttpStep) => void;
  onAddSecret?: (draft: SecretDraft, apply: (name: string) => void) => void;
}) {
  const { number, stepKey, step, problem, onChange, onAddSecret } = props;
  const savedNames = new Set((props.secrets ?? []).map((secret) => secret.name));
  const addSecret = (named: string, usage: WorkspaceSecretUsage, apply: (name: string) => void) =>
    onAddSecret?.(
      {
        name: named !== "" && !savedNames.has(named) ? named : "",
        usage,
        hosts: usage === "http-header" && step.url.kind === "literal" ? hostOf(step.url.url) : [],
      },
      apply,
    );
  const urlSecrets = (props.secrets ?? []).filter((secret) => secret.usage === "http-url");
  const headerSecrets = (props.secrets ?? []).filter((secret) => secret.usage === "http-header");
  const totalHeaders = step.headers.length + step.secretHeaders.length;
  const urlProblem = problem(`step-${stepKey}/http`);
  const headersProblem = problem(`step-${stepKey}/headers`);
  const secretHeadersProblem = problem(`step-${stepKey}/secret-headers`);
  const bodyProblem = problem(`step-${stepKey}/body`);
  const methodProblem = problem(`step-${stepKey}/method`);
  const asProblem = problem(`step-${stepKey}/as`);
  const bodyKind = step.body === null ? "none" : step.body.kind;
  const fields: DraftField[] | null = step.body?.kind === "json" ? step.body.fields : null;
  const setFields = (next: NonNullable<typeof fields>) =>
    onChange({ ...step, body: { kind: "json", fields: next } });
  const setHeader = (index: number, header: HttpStep["headers"][number]) =>
    onChange({ ...step, headers: step.headers.with(index, header) });
  const setSecretHeader = (index: number, header: HttpStep["secretHeaders"][number]) =>
    onChange({ ...step, secretHeaders: step.secretHeaders.with(index, header) });

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-col gap-1">
        <div className="flex flex-col gap-1">
          <select
            aria-label={`Step ${number}, method`}
            value={step.method}
            onChange={(event) =>
              onChange(
                event.target.value === "GET"
                  ? { ...step, method: "GET", body: null }
                  : { ...step, method: "POST" },
              )
            }
            className={selectClass}
            {...invalid(methodProblem)}
          >
            <option value="POST">POST: send data</option>
            <option value="GET">GET: read data</option>
          </select>
          <Problem shown={methodProblem} />
          <select
            aria-label={`Step ${number}, destination type`}
            value={step.url.kind}
            onChange={(event) => {
              const kind = event.target.value;
              if (kind === "secret") {
                onChange({
                  ...step,
                  url: { kind: "secret", secret: urlSecrets[0]?.name ?? "" },
                });
              } else {
                onChange({ ...step, url: { kind: "literal", url: "" } });
              }
            }}
            className={selectClass}
          >
            <option value="literal">Link in this step</option>
            <option value="secret">Secret webhook link</option>
          </select>
          {step.url.kind === "literal" ? (
            <input
              aria-label={`Step ${number}, webhook URL`}
              data-focus={`step-${stepKey}-first`}
              type="url"
              spellCheck={false}
              placeholder="https://example.com/webhook"
              value={step.url.url}
              onChange={(event) =>
                onChange({ ...step, url: { kind: "literal", url: event.target.value } })
              }
              className={inputClass}
              {...invalid(urlProblem)}
            />
          ) : (
            <select
              aria-label={`Step ${number}, secret webhook link`}
              data-focus={`step-${stepKey}-first`}
              value={step.url.secret}
              onChange={(event) =>
                onChange({ ...step, url: { kind: "secret", secret: event.target.value } })
              }
              className={selectClass}
              {...invalid(urlProblem)}
            >
              <option value="" disabled>
                {urlSecrets.length === 0 ? "No webhook links saved yet" : "Choose a secret"}
              </option>
              {step.url.secret !== "" &&
              !urlSecrets.some(
                (secret) => step.url.kind === "secret" && secret.name === step.url.secret,
              ) ? (
                <option value={step.url.secret}>{step.url.secret}</option>
              ) : null}
              {urlSecrets.map((secret) => (
                <option key={secret.name} value={secret.name}>
                  {secret.name}
                </option>
              ))}
            </select>
          )}
        </div>
        <Problem shown={urlProblem} />
        {step.url.kind === "secret" && onAddSecret ? (
          <AddButton
            className="self-start"
            onClick={() => {
              const named = step.url.kind === "secret" ? step.url.secret : "";
              addSecret(named, "http-url", (secret) =>
                onChange({ ...step, url: { kind: "secret", secret } }),
              );
            }}
          >
            New webhook link
          </AddButton>
        ) : step.url.kind === "secret" && urlSecrets.length === 0 && !props.secretsUnavailable ? (
          <p className="m-0 text-[12px] text-muted">
            Add a webhook link in Workspace Settings first.
          </p>
        ) : null}
      </div>

      {props.secretsUnavailable ? (
        <StatusLine tone="muted" icon={Info} label="Secrets unavailable">
          {props.secretsUnavailable}
        </StatusLine>
      ) : null}

      <div className="flex flex-col gap-1">
        <span className="text-[12px] font-medium text-muted">Headers</span>
        {step.headers.map((header, index) => (
          <div key={`h-${index}`} className="flex items-start gap-1">
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <input
                aria-label={`Step ${number}, header ${index + 1} name`}
                value={header.name}
                spellCheck={false}
                placeholder="X-Event"
                onChange={(event) => setHeader(index, { ...header, name: event.target.value })}
                className={inputClass}
              />
              <SimpleValueRow
                label={`Step ${number}, header ${index + 1} value`}
                value={header.value}
                onChange={(value) => setHeader(index, { ...header, value })}
              />
            </div>
            <IconButton
              aria-label={`Remove header ${index + 1}`}
              title="Remove"
              onClick={() =>
                onChange({
                  ...step,
                  headers: step.headers.filter((_, at) => at !== index),
                })
              }
            >
              <Trash2 size={13} aria-hidden />
            </IconButton>
          </div>
        ))}
        <AddButton
          className="self-start"
          disabled={totalHeaders >= MAX_HEADERS}
          onClick={() =>
            onChange({
              ...step,
              headers: [...step.headers, { name: "", value: { kind: "literal", value: "" } }],
            })
          }
        >
          Add header
        </AddButton>
        <Problem shown={headersProblem} />
      </div>

      <div className="flex flex-col gap-1">
        <span className="text-[12px] font-medium text-muted">API keys</span>
        {step.secretHeaders.map((header, index) => (
          <div key={`sh-${index}`} className="flex items-start gap-1">
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <input
                aria-label={`Step ${number}, secret header ${index + 1} name`}
                value={header.name}
                spellCheck={false}
                placeholder="Authorization"
                onChange={(event) =>
                  setSecretHeader(index, { ...header, name: event.target.value })
                }
                className={inputClass}
              />
              <select
                aria-label={`Step ${number}, secret header ${index + 1} secret`}
                value={header.secret}
                onChange={(event) =>
                  setSecretHeader(index, { ...header, secret: event.target.value })
                }
                className={selectClass}
              >
                <option value="" disabled>
                  {headerSecrets.length === 0 ? "No API keys saved yet" : "Choose a secret"}
                </option>
                {header.secret !== "" &&
                !headerSecrets.some((secret) => secret.name === header.secret) ? (
                  <option value={header.secret}>{header.secret}</option>
                ) : null}
                {headerSecrets.map((secret) => (
                  <option key={secret.name} value={secret.name}>
                    {secret.name} ({secret.allowedHosts.join(", ")})
                  </option>
                ))}
              </select>
              <input
                aria-label={`Step ${number}, secret header ${index + 1} prefix`}
                value={header.prefix ?? ""}
                spellCheck={false}
                placeholder="Optional prefix, e.g. Bearer "
                onChange={(event) =>
                  setSecretHeader(index, { ...header, prefix: event.target.value || null })
                }
                className={inputClass}
              />
              {onAddSecret ? (
                <AddButton
                  className="self-start"
                  onClick={() =>
                    addSecret(header.secret, "http-header", (secret) =>
                      setSecretHeader(index, { ...header, secret }),
                    )
                  }
                >
                  New API key
                </AddButton>
              ) : null}
            </div>
            <IconButton
              aria-label={`Remove secret header ${index + 1}`}
              title="Remove"
              onClick={() =>
                onChange({
                  ...step,
                  secretHeaders: step.secretHeaders.filter((_, at) => at !== index),
                })
              }
            >
              <Trash2 size={13} aria-hidden />
            </IconButton>
          </div>
        ))}
        <AddButton
          className="self-start"
          disabled={totalHeaders >= MAX_HEADERS}
          onClick={() =>
            onChange({
              ...step,
              secretHeaders: [
                ...step.secretHeaders,
                { name: "Authorization", secret: headerSecrets[0]?.name ?? "", prefix: "Bearer " },
              ],
            })
          }
        >
          Add API key header
        </AddButton>
        <Problem shown={secretHeadersProblem} />
      </div>

      {step.method === "GET" ? null : (
        <div className="flex flex-col gap-1">
          <span className="text-[12px] font-medium text-muted">Body</span>
          <select
            aria-label={`Step ${number}, body type`}
            value={bodyKind}
            onChange={(event) => {
              const next = event.target.value;
              if (next === "none") {
                onChange({ ...step, body: null });
              } else if (next === "json") {
                onChange({
                  ...step,
                  body: {
                    kind: "json",
                    fields: [
                      { key: "title", value: { kind: "formula", expression: "record.Title" } },
                    ],
                  },
                });
              } else {
                onChange({ ...step, body: { kind: "text", template: "" } });
              }
            }}
            className={selectClass}
          >
            <option value="none">No body</option>
            <option value="json">JSON fields</option>
            <option value="text">Text template</option>
          </select>

          {fields ? (
            <div className="flex flex-col gap-1.5 pt-1">
              {fields.map((entry, index) => (
                <div key={`bf-${index}`} className="flex items-start gap-1">
                  <div className="flex min-w-0 flex-1 flex-col gap-1">
                    <input
                      aria-label={`Step ${number}, body field ${index + 1} name`}
                      value={entry.key}
                      spellCheck={false}
                      placeholder="Field name"
                      onChange={(event) =>
                        setFields(fields.with(index, { ...entry, key: event.target.value }))
                      }
                      className={inputClass}
                    />
                    <TypedValueInput
                      mode="json"
                      label={`Step ${number}, body field ${index + 1} value`}
                      value={entry.value}
                      number={entry.number ?? false}
                      numberItems={entry.numberItems}
                      problem={problem(`step-${stepKey}/body/${index}`)}
                      itemProblem={(at) => problem(`step-${stepKey}/body/${index}/${at}`)}
                      onChange={(value, number, numberItems) =>
                        setFields(
                          fields.with(index, { key: entry.key, value, number, numberItems }),
                        )
                      }
                    />
                  </div>
                  <IconButton
                    aria-label={`Remove body field ${index + 1}`}
                    title="Remove"
                    onClick={() => setFields(fields.filter((_, at) => at !== index))}
                  >
                    <Trash2 size={13} aria-hidden />
                  </IconButton>
                </div>
              ))}
              <AddButton
                className="self-start"
                onClick={() =>
                  setFields([...fields, { key: "", value: { kind: "literal", value: "" } }])
                }
              >
                Add field
              </AddButton>
            </div>
          ) : step.body?.kind === "text" ? (
            <textarea
              aria-label={`Step ${number}, body text`}
              rows={3}
              value={step.body.template}
              placeholder="Record {record.Title} was added."
              onChange={(event) =>
                onChange({ ...step, body: { kind: "text", template: event.target.value } })
              }
              className={`${inputClass} resize-y`}
              {...invalid(bodyProblem)}
            />
          ) : null}
          <Problem shown={bodyProblem} />
        </div>
      )}

      <label className="flex flex-col gap-1">
        <span className="text-[12px] font-medium text-muted">Save the answer as</span>
        <input
          aria-label={`Step ${number}, save the answer as`}
          value={step.as ?? ""}
          spellCheck={false}
          placeholder="Optional, such as stats"
          onChange={(event) =>
            onChange({ ...step, as: event.target.value === "" ? null : event.target.value })
          }
          className={`${inputClass} font-mono text-[12px]`}
          {...invalid(asProblem)}
        />
        <Problem shown={asProblem} />
        {step.as === null ? null : (
          <span className="text-[12px] text-muted">
            dohc reads the JSON answer, up to 192 KiB. Later steps use it in formulas, such as{" "}
            <code className="font-mono">{step.as}.count</code>.
          </span>
        )}
      </label>

      <StatusLine tone="muted" icon={Info} label="Confirmation required">
        Confirm this step with Allow before it sends. Runs only while nobody else can edit this
        Collection.
      </StatusLine>
    </div>
  );
}
