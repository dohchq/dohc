// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateDatasetFormFrontend, type DatasetFormField } from "./datasetFormFrontend";

interface Request {
  id: string;
  op: string;
  operation?: string;
  idempotencyKey: string;
  input?: { values: Record<string, unknown> };
  bytesBase64?: string;
  request?: {
    action: string;
    token?: string;
    idempotencyKey?: string;
    input?: { values: Record<string, unknown> };
  };
}
const field = (
  fieldId: string,
  type: DatasetFormField["type"] = "text",
  options: Partial<DatasetFormField> = {},
): DatasetFormField => ({
  fieldId,
  name: fieldId,
  type,
  required: false,
  omitWhenEmpty: false,
  ...options,
});
function mount(
  fields: DatasetFormField[],
  store = {
    attempt: null as null | {
      token: string;
      idempotencyKey: string;
      input: { values: Record<string, unknown> };
    },
  },
  manualAttempts = false,
) {
  const parent = {} as Window,
    frame = Object.assign(new EventTarget(), { parent });
  const requests: Request[] = [],
    attempts: Request[] = [];
  const port = {
    onmessage: undefined as ((event: { data: unknown }) => void) | undefined,
    postMessage: vi.fn((request: Request) => {
      if (request.op !== "backend.attempt") {
        requests.push(structuredClone(request));
        return;
      }
      attempts.push(structuredClone(request));
      if (manualAttempts) return;
      if (request.request?.action === "save" && !store.attempt)
        store.attempt = {
          token: "t".repeat(43),
          idempotencyKey: request.request.idempotencyKey!,
          input: structuredClone(request.request.input!),
        };
      if (request.request?.action === "clear" && store.attempt?.token === request.request.token)
        store.attempt = null;
      port.onmessage?.({
        data: { id: request.id, ok: true, value: { attempt: structuredClone(store.attempt) } },
      });
    }),
    start() {},
  };
  const source = generateDatasetFormFrontend({ title: "Register", operation: "register", fields })[
    "frontend.js"
  ].replace("import './frontend.css';\n", "");
  new Function("window", "document", "crypto", "setTimeout", "clearTimeout", source)(
    frame,
    document,
    crypto,
    setTimeout,
    clearTimeout,
  );
  const connect = async (source: Window = parent) => {
    frame.dispatchEvent(
      new MessageEvent("message", {
        source,
        data: { kind: "dohc-app-channel", version: 1 },
        ports: [port as unknown as MessagePort],
      }),
    );
    await Promise.resolve();
  };
  const submit = async () => {
    document
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await Promise.resolve();
    await Promise.resolve();
  };
  const reply = async (data: object, index = requests.length - 1) => {
    port.onmessage?.({ data: { id: requests[index]!.id, ...data } });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  };
  const success = () =>
    reply({ ok: true, value: { result: { id: 42 }, revision: 1, replayed: false } });
  return {
    requests,
    attempts,
    store,
    connect,
    submit,
    reply,
    success,
    refuseAttempt: async (status: number) => {
      port.onmessage?.({ data: { id: attempts.at(-1)!.id, ok: false, status } });
      await Promise.resolve();
    },
    replyAttempt: async (value: unknown) => {
      port.onmessage?.({ data: { id: attempts.at(-1)!.id, ok: true, value } });
      await Promise.resolve();
      await Promise.resolve();
    },
  };
}
const status = () => document.querySelector('[role="status"]')!.textContent;
beforeEach(() => {
  document.body.replaceChildren();
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("dataset form frontend", () => {
  it("explains the asterisk only on forms that use it, including after a second response", async () => {
    const app = mount([field("Question")]);
    await app.connect();
    const intro = document.querySelector<HTMLElement>(".intro")!;
    expect(intro.hidden).toBe(true);
    await app.submit();
    await app.success();
    document.querySelector<HTMLButtonElement>("main > button")!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(document.querySelector("form")!.hidden).toBe(false);
    expect(intro.hidden).toBe(true);
  });
  it("checks a web address by the rule the Collection's save uses before sending", async () => {
    const app = mount([field("Site", "url")]);
    await app.connect();
    const input = document.querySelector<HTMLInputElement>("#field-0")!;
    input.value = "https:dohc.dev";
    await app.submit();
    expect(app.requests).toHaveLength(0);
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(input.validationMessage).toBe("Enter a web address starting with https:// or http://.");

    input.value = "https://dohc.dev";
    input.dispatchEvent(new Event("input"));
    await app.submit();
    expect(app.requests).toHaveLength(1);
  });
  it("rejects more than the operation's file limit before uploading any file", async () => {
    const app = mount(
      Array.from({ length: 33 }, (_, index) => field(`file${index}`, "attachment")),
    );
    await app.connect();
    for (const input of document.querySelectorAll("input"))
      Object.defineProperty(input, "files", { value: [new File(["bytes"], `${input.name}.txt`)] });
    await app.submit();
    expect(app.requests).toHaveLength(0);
    expect(status()).toBe("Choose 32 files or fewer for one response.");
  });
  it("uploads every field with separate retry identities and restores the complete saved response", async () => {
    vi.stubGlobal(
      "FileReader",
      class {
        result = "data:application/pdf;base64,JVBERg==";
        onload?: () => void;
        readAsDataURL() {
          this.onload?.();
        }
      },
    );
    const fields = [
      field("receipt", "attachment", { required: true }),
      field("waiver", "attachment", { required: true }),
    ];
    const app = mount(fields);
    await app.connect();
    for (const input of document.querySelectorAll("input"))
      Object.defineProperty(input, "files", { value: [new File(["%PDF"], `${input.name}.pdf`)] });
    await app.submit();
    await Promise.resolve();
    await app.reply({ ok: true, value: { file: { fileId: "receipt_abcdefghijklmnop" } } });
    await Promise.resolve();
    expect(app.requests[1]!.op).toBe("backend.upload");
    expect(app.requests[1]!.idempotencyKey).not.toBe(app.requests[0]!.idempotencyKey);
    await vi.advanceTimersByTimeAsync(90_001);
    await app.submit();
    expect(app.requests[2]!.idempotencyKey).toBe(app.requests[1]!.idempotencyKey);
    await app.reply({ ok: true, value: { file: { fileId: "waiver_abcdefghijklmnop" } } });
    expect(app.requests[3]).toMatchObject({
      op: "backend.invoke",
      input: { values: { receipt: "receipt_abcdefghijklmnop", waiver: "waiver_abcdefghijklmnop" } },
    });
    await vi.advanceTimersByTimeAsync(30000);
    document.body.replaceChildren();
    const reopened = mount(fields, app.store);
    await reopened.connect();
    await reopened.submit();
    expect(reopened.requests).toHaveLength(1);
    expect(reopened.requests[0]).toMatchObject({
      op: "backend.invoke",
      idempotencyKey: app.requests[3]!.idempotencyKey,
      input: app.requests[3]!.input,
    });
    await reopened.success();
  });

  it("gives a file upload time in proportion to its size before calling it unconfirmed", async () => {
    const app = mount([field("receipt", "attachment", { required: true })]);
    await app.connect();
    Object.defineProperty(document.querySelector("input")!, "files", {
      value: [new File([new Uint8Array(2 * 1024 * 1024)], "receipt.pdf")],
    });
    await app.submit();
    for (let turn = 0; turn < 50 && !app.requests.some((r) => r.op === "backend.upload"); turn++)
      await vi.advanceTimersByTimeAsync(0);
    expect(app.requests.at(-1)!.op).toBe("backend.upload");
    // 90 s plus 2 MiB at 128 KiB/s.
    await vi.advanceTimersByTimeAsync(105_999);
    expect(status()).toBe("Sending your response. Keep this page open until it is confirmed.");
    await vi.advanceTimersByTimeAsync(1);
    expect(status()).toBe(
      "The file upload is unconfirmed. Try again with the same file. Keep this page open.",
    );
  });

  it("rejects malformed choice output and does not display undeclared private fields or counts", async () => {
    const app = mount([
      field("product", "relation", {
        relation: {
          operation: "publicChoices",
          keyFieldId: "code",
          labelFieldId: "label",
          keyType: "text",
          many: true,
        },
      }),
    ]);
    await app.connect();
    await app.reply({
      ok: true,
      value: {
        result: {
          rows: [{ id: "one", values: { code: "one", label: "Visible", secret: "PRIVATE" } }],
          nextCursor: null,
          count: 999,
        },
      },
    });
    expect(document.body.textContent).not.toMatch(/PRIVATE|999|Visible/);
    expect(document.body.textContent).toContain("Choices could not load");
    [...document.querySelectorAll("button")]
      .find((button) => button.textContent === "Search")!
      .click();
    await app.reply({ ok: false, status: 404 });
    expect(document.querySelectorAll("select option")).toHaveLength(0);
  });

  it("keeps exact input and idempotency identity after ambiguous response and later refusal", async () => {
    const app = mount([field("name")]);
    await app.connect();
    document.querySelector<HTMLInputElement>("input")!.value = "Alex";
    await app.submit();
    await vi.advanceTimersByTimeAsync(30000);
    document.querySelector<HTMLInputElement>("input")!.value = "Changed";
    await app.submit();
    expect(app.requests[1]!.input).toEqual(app.requests[0]!.input);
    expect(app.requests[1]!.idempotencyKey).toBe(app.requests[0]!.idempotencyKey);
    await app.reply({ ok: false, status: 404 });
    await app.submit();
    expect(app.requests[2]!.idempotencyKey).toBe(app.requests[0]!.idempotencyKey);
    await app.success();
  });
});

it("restores the exact saved response after reload without reuploading its receipt", async () => {
  const saved = {
    token: "r".repeat(43),
    idempotencyKey: "original",
    input: { values: { name: "Alex", receipt: "file_abcdefghijklmnop" } },
  };
  const store = { attempt: saved };
  const app = mount([field("name"), field("receipt", "attachment", { required: true })], store);
  await app.connect();
  expect(document.querySelector<HTMLInputElement>('[type="text"]')!.value).toBe("Alex");
  expect(document.querySelector("fieldset")!.disabled).toBe(true);
  await app.submit();
  expect(app.requests).toHaveLength(1);
  expect(app.requests[0]).toMatchObject({
    op: "backend.invoke",
    idempotencyKey: saved.idempotencyKey,
    input: saved.input,
  });
  await app.success();
  expect(store.attempt).toEqual(saved);
  document.body.replaceChildren();
  const reopened = mount(
    [field("name"), field("receipt", "attachment", { required: true })],
    store,
  );
  await reopened.connect();
  await reopened.submit();
  expect(reopened.requests[0]).toMatchObject({
    op: "backend.invoke",
    idempotencyKey: saved.idempotencyKey,
    input: saved.input,
  });
  await reopened.success();
});

it("keeps this tab's draft and never submits another tab's answers", async () => {
  const app = mount([field("name")], { attempt: null }, true);
  await app.connect();
  expect(document.querySelector("fieldset")!.disabled).toBe(true);
  await app.replyAttempt({ attempt: null });
  document.querySelector<HTMLInputElement>("input")!.value = "Second tab";
  await app.submit();
  expect(app.requests).toHaveLength(0);
  expect(app.attempts.at(-1)!.request).toMatchObject({
    action: "save",
    input: { values: { name: "Second tab" } },
  });
  const first = {
    token: "f".repeat(43),
    idempotencyKey: "first-tab",
    input: { values: { name: "First tab" } },
  };
  await app.replyAttempt({ attempt: first });
  expect(app.requests).toHaveLength(0);
  expect(status()).toMatch(/another response/i);
  expect(document.querySelector<HTMLInputElement>("input")!.value).toBe("Second tab");
  expect(app.attempts.filter((request) => request.request?.action === "clear")).toHaveLength(0);
  const key = app.attempts.at(-1)!.request!.idempotencyKey;
  await app.submit();
  expect(app.attempts.at(-1)!.request).toMatchObject({
    action: "save",
    idempotencyKey: key,
    input: { values: { name: "Second tab" } },
  });
  await app.replyAttempt({
    attempt: {
      token: "s".repeat(43),
      idempotencyKey: key,
      input: { values: { name: "Second tab" } },
    },
  });
  expect(app.requests).toHaveLength(1);
  expect(app.requests[0]).toMatchObject({
    idempotencyKey: key,
    input: { values: { name: "Second tab" } },
  });
  await app.success();
  expect(status()).toBe("Response received.");
});

it("shows a receipt after reopening without replaying or revealing the previous answer", async () => {
  const app = mount([field("name")], { attempt: null }, true);
  await app.connect();
  const token = "x".repeat(43);
  await app.replyAttempt({ attempt: null, committedToken: token });
  expect(status()).toBe("Response received.");
  expect(document.querySelector("form")!.hidden).toBe(true);
  expect(document.querySelector<HTMLInputElement>("input")!.value).toBe("");
  expect(app.requests).toHaveLength(0);
  document.querySelector<HTMLButtonElement>("main > button")!.click();
  expect(app.attempts.at(-1)!.request).toEqual({ action: "clear", token });
  await app.replyAttempt({ attempt: null });
  expect(document.querySelector("form")!.hidden).toBe(false);
  expect(document.querySelector("fieldset")!.disabled).toBe(false);
  expect(document.querySelector<HTMLButtonElement>("button[type=submit]")!.disabled).toBe(false);
  expect(app.requests).toHaveLength(0);
});

it("can use a host without receipt checks, but keeps access refusals locked", async () => {
  const app = mount([field("name")], { attempt: null }, true);
  await app.connect();
  await app.refuseAttempt(400);
  expect(app.attempts.map((item) => item.request?.action)).toEqual(["resume", "get"]);
  await app.replyAttempt({ attempt: null });
  expect(document.querySelector("fieldset")!.disabled).toBe(false);
  document.body.replaceChildren();
  const denied = mount([field("name")], { attempt: null }, true);
  await denied.connect();
  await denied.refuseAttempt(404);
  await denied.refuseAttempt(404);
  await denied.submit();
  expect(denied.requests).toHaveLength(0);
  expect(document.querySelector("fieldset")!.disabled).toBe(true);
  expect(status()).toContain("Reload");
});

it("keeps the response locked when durable lookup fails", async () => {
  const app = mount([field("name")], { attempt: null }, true);
  await app.connect();
  await vi.advanceTimersByTimeAsync(30000);
  await app.submit();
  expect(app.requests).toHaveLength(0);
  expect(document.querySelector("fieldset")!.disabled).toBe(true);
  expect(status()).toContain("Reload to try again");
});
