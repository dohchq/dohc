// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { StrictMode, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AppBackendError,
  AppProvider,
  appBudget,
  createAppClient,
  isAppBackendError,
  mutationKey,
  useAppUser,
  useDatasetMutation,
  useDatasetPages,
  useDatasetQuery,
} from "./app";
import {
  AppShell,
  Badge,
  Button,
  Callout,
  Card,
  Checkbox,
  DataTable,
  Field,
  Grid,
  Input,
  Modal,
  PageHeader,
  ProgressBar,
  Select,
  Stack,
  StatCard,
  Tabs,
  formatCompact,
  formatCurrency,
  formatDate,
  formatNumber,
  formatPercent,
} from "./ui";
import { Sparkline } from "./charts";

afterEach(cleanup);

function makeFakePort() {
  const sent: Array<Record<string, unknown>> = [];
  let onMessage: ((event: MessageEvent) => void) | null = null;
  let closed = false;
  const port = {
    postMessage(message: Record<string, unknown>) {
      if (closed) throw new Error("Port closed");
      sent.push(message);
    },
    start() {},
    close() {
      closed = true;
    },
    set onmessage(handler: ((event: MessageEvent) => void) | null) {
      onMessage = handler;
    },
    get onmessage() {
      return onMessage;
    },
  } as unknown as MessagePort;

  const reply = (payload: Record<string, unknown>) => {
    onMessage?.({ data: payload } as MessageEvent);
  };

  return { port, sent, reply, isClosed: () => closed };
}

describe("dohc/app", () => {
  it("sends exact broker wire keys and surfaces structured refusals", async () => {
    const fake = makeFakePort();
    const client = createAppClient({ port: fake.port });

    const readPromise = client.read<{ total: number }>("monthlyTotal", { month: "2026-11" });
    expect(fake.sent).toHaveLength(1);
    expect(Object.keys(fake.sent[0]!).sort()).toEqual([
      "id",
      "idempotencyKey",
      "input",
      "op",
      "operation",
      "readOnly",
    ]);
    expect(fake.sent[0]!.op).toBe("backend.invoke");
    expect(fake.sent[0]!.readOnly).toBe(true);
    fake.reply({
      id: fake.sent[0]!.id,
      ok: true,
      value: { result: { total: 420 }, revision: 3, replayed: false },
    });
    expect(await readPromise).toEqual({ total: 420 });

    const refused = client.invoke("addExpense", { amount: 15 }, "k-1");
    fake.reply({
      id: fake.sent[1]!.id,
      ok: false,
      status: 409,
      error: { code: "budget_locked", message: "Month is closed." },
    });
    await expect(refused).rejects.toMatchObject({
      name: "AppBackendError",
      status: 409,
      message: "Month is closed.",
      refusal: { code: "budget_locked", message: "Month is closed." },
      uncertain: false,
    });

    expect(mutationKey("save")).toMatch(/^save:/);
    expect(isAppBackendError(new AppBackendError(503))).toBe(true);
    expect(new AppBackendError(503).uncertain).toBe(true);

    const poisonedInput = {
      name: "receipt.pdf",
      contentType: "application/pdf",
      bytes: new Uint8Array([37, 80, 68, 70, 45]),
      idempotencyKey: "spoofed-key",
      op: "backend.invoke",
      id: "spoofed-id",
    };
    const uploadPromise = client.upload(poisonedInput, "explicit-upload-key");
    await waitFor(() => expect(fake.sent).toHaveLength(3));
    const uploadMsg = fake.sent[2]!;
    expect(Object.keys(uploadMsg).sort()).toEqual([
      "bytes",
      "contentType",
      "id",
      "idempotencyKey",
      "name",
      "op",
    ]);
    expect(uploadMsg.op).toBe("backend.upload");
    expect(uploadMsg.bytes).toBeInstanceOf(ArrayBuffer);
    expect(new Uint8Array(uploadMsg.bytes as ArrayBuffer)).toEqual(
      new Uint8Array([37, 80, 68, 70, 45]),
    );
    expect(uploadMsg.idempotencyKey).toBe("explicit-upload-key");
    expect(uploadMsg.id).not.toBe("spoofed-id");
    fake.reply({
      id: uploadMsg.id,
      ok: true,
      value: {
        file: {
          fileId: "f-1",
          name: "receipt.pdf",
          contentType: "application/pdf",
          byteLength: 5,
          sha256: "abc",
        },
        replayed: false,
      },
    });
    expect((await uploadPromise).file.fileId).toBe("f-1");

    const downloadPromise = client.file("f-1", "readReceipt", { id: "r-1" });
    await waitFor(() => expect(fake.sent).toHaveLength(4));
    const fileBytes = new Uint8Array([37, 80, 68, 70, 45]).buffer;
    fake.reply({
      id: fake.sent[3]!.id,
      ok: true,
      value: {
        file: {
          fileId: "f-1",
          name: "receipt.pdf",
          contentType: "application/pdf",
          byteLength: 5,
          sha256: "abc",
        },
        bytes: fileBytes,
      },
    });
    const downloaded = await downloadPromise;
    expect(downloaded.bytes).toBe(fileBytes);
    expect(downloaded.blob().type).toBe("application/pdf");
    expect(downloaded.blob().size).toBe(5);

    const large = client.upload(
      {
        name: "scan.pdf",
        contentType: "application/pdf",
        bytes: new Uint8Array(20 * 1024 * 1024 + 1),
      },
      "large-key",
    );
    large.catch(() => {});
    await waitFor(() => expect(fake.sent).toHaveLength(5));
    expect(fake.sent[4]).toMatchObject({ op: "backend.upload", idempotencyKey: "large-key" });
    const oversize = new Uint8Array(100 * 1024 * 1024 + 1);
    await expect(
      client.upload(
        { name: "huge.pdf", contentType: "application/pdf", bytes: oversize },
        "oversize-key",
      ),
    ).rejects.toMatchObject({
      status: 413,
      message: expect.stringMatching(/104857600 bytes.*104857601 bytes/),
    });
    client.close();
  });

  it("gives file transfers 90 s plus their bytes at 128 KiB/s before calling them uncertain", async () => {
    vi.useFakeTimers();
    try {
      const fake = makeFakePort();
      const client = createAppClient({ port: fake.port });
      const settled = (promise: Promise<unknown>) => {
        const state = { error: undefined as unknown };
        promise.catch((error: unknown) => (state.error = error));
        return state;
      };
      const upload = settled(
        client.upload(
          {
            name: "scan.pdf",
            contentType: "application/pdf",
            bytes: new Uint8Array(2 * 1024 * 1024),
          },
          "slow-key",
        ),
      );
      for (let turn = 0; turn < 20 && fake.sent.length === 0; turn++)
        await vi.advanceTimersByTimeAsync(0);
      expect(fake.sent[0]).toMatchObject({ op: "backend.upload" });
      await vi.advanceTimersByTimeAsync(90_000 + 16_000 - 1);
      expect(upload.error).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(upload.error).toMatchObject({ status: 503 });

      // A read's size is unknown until it arrives, so it gets the time a 100 MiB file needs.
      const read = settled(client.file("f-1", "readReceipt"));
      await vi.advanceTimersByTimeAsync(90_000 + 800_000 - 1);
      expect(read.error).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(read.error).toMatchObject({ status: 503 });
      client.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("captures the host port before AppProvider mounts and survives StrictMode remounts", async () => {
    const fake = makeFakePort();
    const fakeParent = {} as Window;
    const originalParent = Object.getOwnPropertyDescriptor(window, "parent");
    Object.defineProperty(window, "parent", { configurable: true, value: fakeParent });
    const budget = {
      maxInFlight: 4,
      calls: { burst: 30, refillMs: 2000 },
      files: { burst: 120, refillMs: 250 },
    };
    const event = new MessageEvent("message", {
      data: { kind: "dohc-app-channel", version: 1, budget },
      ports: [fake.port],
    });
    Object.defineProperty(event, "source", { value: fakeParent });
    window.dispatchEvent(event);
    if (originalParent) Object.defineProperty(window, "parent", originalParent);
    await expect(appBudget()).resolves.toEqual(budget);

    function Probe() {
      const q = useDatasetQuery<{ ok: boolean }>("ping");
      return <span>{q.loading ? "loading" : q.data?.ok ? "connected" : "failed"}</span>;
    }

    const first = render(
      <StrictMode>
        <AppProvider>
          <Probe />
        </AppProvider>
      </StrictMode>,
    );
    expect(fake.isClosed()).toBe(false);
    expect(fake.sent.length).toBeGreaterThanOrEqual(1);
    for (const msg of fake.sent) {
      fake.reply({
        id: msg.id,
        ok: true,
        value: { result: { ok: true }, revision: 1, replayed: false },
      });
    }
    await waitFor(() => expect(screen.getByText("connected")).toBeTruthy());

    first.unmount();
    expect(fake.isClosed()).toBe(false);

    const beforeCount = fake.sent.length;
    render(
      <AppProvider>
        <Probe />
      </AppProvider>,
    );
    expect(fake.sent.length).toBe(beforeCount + 1);
    fake.reply({
      id: fake.sent[beforeCount]!.id,
      ok: true,
      value: { result: { ok: true }, revision: 2, replayed: false },
    });
    await waitFor(() => expect(screen.getByText("connected")).toBeTruthy());

    // Two port-less createAppClient() calls share the host channel without clobbering or closing it.
    const implicitA = createAppClient();
    const implicitB = createAppClient();
    expect(implicitA).toBe(implicitB);
    const countBeforeImplicit = fake.sent.length;
    const reqA = implicitA.read<{ a: number }>("opA");
    const reqB = implicitB.read<{ b: number }>("opB");
    implicitB.close();
    expect(fake.isClosed()).toBe(false);
    fake.reply({
      id: fake.sent[countBeforeImplicit]!.id,
      ok: true,
      value: { result: { a: 1 }, revision: 3, replayed: false },
    });
    fake.reply({
      id: fake.sent[countBeforeImplicit + 1]!.id,
      ok: true,
      value: { result: { b: 2 }, revision: 3, replayed: false },
    });
    expect(await reqA).toEqual({ a: 1 });
    expect(await reqB).toEqual({ b: 2 });

    const persistedHide = new Event("pagehide");
    Object.defineProperty(persistedHide, "persisted", { value: true });
    window.dispatchEvent(persistedHide);
    expect(fake.isClosed()).toBe(false);
    const countAfterBfcache = fake.sent.length;
    const reqC = createAppClient().read<{ c: number }>("opC");
    fake.reply({
      id: fake.sent[countAfterBfcache]!.id,
      ok: true,
      value: { result: { c: 3 }, revision: 4, replayed: false },
    });
    expect(await reqC).toEqual({ c: 3 });

    const finalHide = new Event("pagehide");
    Object.defineProperty(finalHide, "persisted", { value: false });
    window.dispatchEvent(finalHide);
    expect(fake.isClosed()).toBe(true);
  });

  it("clears query data on scope change and guards late replies without refetch loops", async () => {
    const fake = makeFakePort();
    const client = createAppClient({ port: fake.port });

    function View({ op, month }: { op: string; month: string }) {
      const query = useDatasetQuery<{ label: string }>(op, { month });
      return (
        <div>
          <span>{query.loading ? "loading" : "idle"}</span>
          <span>data:{query.data?.label ?? "none"}</span>
          <span>rev:{query.revision ?? "none"}</span>
          <span>err:{query.error?.status ?? "none"}</span>
        </div>
      );
    }

    const { rerender } = render(
      <AppProvider client={client}>
        <View op="summary" month="Oct" />
      </AppProvider>,
    );
    expect(fake.sent).toHaveLength(1);
    fake.reply({
      id: fake.sent[0]!.id,
      ok: true,
      value: { result: { label: "October" }, revision: 7, replayed: false },
    });
    await waitFor(() => expect(screen.getByText("data:October")).toBeTruthy());

    rerender(
      <AppProvider client={client}>
        <View op="summary" month="Oct" />
      </AppProvider>,
    );
    expect(fake.sent).toHaveLength(1);

    rerender(
      <AppProvider client={client}>
        <View op="summary" month="Nov" />
      </AppProvider>,
    );
    expect(fake.sent).toHaveLength(2);
    const novId = fake.sent[1]!.id;

    rerender(
      <AppProvider client={client}>
        <View op="missingOp" month="Oct" />
      </AppProvider>,
    );
    expect(screen.getByText("data:none")).toBeTruthy();
    expect(screen.getByText("rev:none")).toBeTruthy();
    expect(fake.sent).toHaveLength(3);

    fake.reply({ id: fake.sent[2]!.id, ok: false, status: 404 });
    await waitFor(() => expect(screen.getByText("err:404")).toBeTruthy());
    expect(screen.getByText("data:none")).toBeTruthy();
    expect(screen.getByText("rev:none")).toBeTruthy();

    fake.reply({
      id: novId,
      ok: true,
      value: { result: { label: "StaleNov" }, revision: 8, replayed: false },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.getByText("err:404")).toBeTruthy();
    expect(screen.getByText("data:none")).toBeTruthy();
    expect(screen.getByText("rev:none")).toBeTruthy();
    client.close();
  });

  it("returns the same query state while nothing about the read changes", async () => {
    const fake = makeFakePort();
    const client = createAppClient({ port: fake.port });
    const seen: unknown[] = [];
    function Reader({ tick }: { tick: number }) {
      seen.push(useDatasetQuery("list", { month: "2026-11" }));
      return <span>{tick}</span>;
    }
    const view = (tick: number) => (
      <AppProvider client={client}>
        <Reader tick={tick} />
      </AppProvider>
    );
    const { rerender } = render(view(0));
    fake.reply({
      id: fake.sent[0]!.id,
      ok: true,
      value: { result: [1], revision: 1, replayed: false },
    });
    await waitFor(() => expect((seen.at(-1) as { data?: unknown }).data).toEqual([1]));
    const settled = seen.at(-1);
    for (let tick = 1; tick <= 3; tick++) rerender(view(tick));
    expect(seen.slice(-3).every((state) => state === settled)).toBe(true);
    expect(fake.sent).toHaveLength(1);
  });

  it("handles unserializable query inputs without throwing during render", async () => {
    const fake = makeFakePort();
    const client = createAppClient({ port: fake.port });
    const circular: Record<string, unknown> = {};
    circular.self = circular;

    function QueryProbe({ input, enabled }: { input: unknown; enabled: boolean }) {
      const query = useDatasetQuery("probe", input, { enabled });
      return (
        <div>
          <span>loading:{String(query.loading)}</span>
          <span>err:{query.error?.status ?? "none"}</span>
        </div>
      );
    }

    const { rerender } = render(
      <AppProvider client={client}>
        <QueryProbe input={circular} enabled={false} />
      </AppProvider>,
    );
    expect(screen.getByText("loading:false")).toBeTruthy();
    expect(screen.getByText("err:none")).toBeTruthy();
    expect(fake.sent).toHaveLength(0);

    rerender(
      <AppProvider client={client}>
        <QueryProbe input={circular} enabled />
      </AppProvider>,
    );
    await waitFor(() => expect(screen.getByText("err:400")).toBeTruthy());
    expect(screen.getByText("loading:false")).toBeTruthy();
    expect(fake.sent).toHaveLength(0);

    rerender(
      <AppProvider client={client}>
        <QueryProbe input={() => {}} enabled />
      </AppProvider>,
    );
    await waitFor(() => expect(screen.getByText("err:400")).toBeTruthy());
    expect(fake.sent).toHaveLength(0);
    client.close();
  });

  it("snapshots original operation and preserves overlapping uncertain mutation retry keys", async () => {
    const fake = makeFakePort();
    const client = createAppClient({ port: fake.port });
    const mutablePayload = { amount: 10 };

    function Form({ operation }: { operation: string }) {
      const save = useDatasetMutation<unknown, { saved: boolean }>(operation);
      return (
        <div>
          <span>pending:{String(save.pending)}</span>
          <span>uncertain:{String(save.uncertain)}</span>
          <span>err:{save.error?.status ?? "none"}</span>
          <button
            type="button"
            onClick={() => {
              void save.mutate(mutablePayload).catch(() => {});
            }}
          >
            Save
          </button>
          <button
            type="button"
            onClick={() => {
              void save.mutate({ amount: 20 }).catch(() => {});
            }}
          >
            SaveB
          </button>
          <button
            type="button"
            onClick={() => {
              void save.mutate(null).catch(() => {});
            }}
          >
            SaveNull
          </button>
          <button
            type="button"
            onClick={() => {
              void save.mutate(() => {}).catch(() => {});
            }}
          >
            SaveBad
          </button>
          {save.uncertain ? (
            <>
              <button
                type="button"
                onClick={() => {
                  void save.retry().catch(() => {});
                }}
              >
                Retry
              </button>
              <button
                type="button"
                onClick={() => {
                  void save.retry().catch(() => {});
                  save.discardPending();
                  void save.retry().catch(() => {});
                }}
              >
                RetryDiscardRetry
              </button>
              <button
                type="button"
                onClick={() => {
                  const capturedRetry = save.retry;
                  void (async () => {
                    try {
                      await capturedRetry();
                    } catch {}
                    await capturedRetry();
                  })();
                }}
              >
                RetryTwiceSequentially
              </button>
            </>
          ) : null}
        </div>
      );
    }

    const { rerender } = render(
      <AppProvider client={client}>
        <Form operation="opA" />
      </AppProvider>,
    );

    // Unserializable input rejects cleanly and never sticks pending.
    fireEvent.click(screen.getByRole("button", { name: "SaveBad" }));
    await waitFor(() => expect(screen.getByText("pending:false")).toBeTruthy());
    expect(fake.sent).toHaveLength(0);

    // Null input is preserved instead of coerced to {}.
    fireEvent.click(screen.getByRole("button", { name: "SaveNull" }));
    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0]!.input).toBeNull();
    fake.reply({
      id: fake.sent[0]!.id,
      ok: true,
      value: { result: { saved: true }, revision: 1, replayed: false },
    });
    await waitFor(() => expect(screen.getByText("pending:false")).toBeTruthy());

    // Overlapping writes A and B both fail with 503 out of order (B then A).
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    fireEvent.click(screen.getByRole("button", { name: "SaveB" }));
    expect(fake.sent).toHaveLength(3);
    const keyA = fake.sent[1]!.idempotencyKey;
    const keyB = fake.sent[2]!.idempotencyKey;
    fake.reply({ id: fake.sent[2]!.id, ok: false, status: 503 });
    fake.reply({ id: fake.sent[1]!.id, ok: false, status: 503 });

    const retryButton = await screen.findByRole("button", { name: "Retry" });

    // Mutate payload A and switch operation prop before retrying.
    mutablePayload.amount = 999;
    rerender(
      <AppProvider client={client}>
        <Form operation="opB" />
      </AppProvider>,
    );

    // Double-clicking Retry for the same retained write coalesces to a single RPC.
    fireEvent.click(retryButton);
    fireEvent.click(retryButton);
    expect(fake.sent).toHaveLength(4);
    expect(fake.sent[3]!.operation).toBe("opA");
    expect(fake.sent[3]!.input).toEqual({ amount: 20 });
    expect(fake.sent[3]!.idempotencyKey).toBe(keyB);
    fake.reply({
      id: fake.sent[3]!.id,
      ok: true,
      value: { result: { saved: true }, revision: 4, replayed: true },
    });
    await waitFor(() => expect(screen.getByText("pending:false")).toBeTruthy());
    expect(screen.getByText("uncertain:true")).toBeTruthy();

    // Second retry replays A with its snapshotted immutable payload and original key.
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(fake.sent).toHaveLength(5);
    expect(fake.sent[4]!.operation).toBe("opA");
    expect(fake.sent[4]!.input).toEqual({ amount: 10 });
    expect(fake.sent[4]!.idempotencyKey).toBe(keyA);
    fake.reply({
      id: fake.sent[4]!.id,
      ok: true,
      value: { result: { saved: true }, revision: 5, replayed: true },
    });
    await waitFor(() => expect(screen.queryByRole("button", { name: "Retry" })).toBeNull());
    expect(screen.getByText("uncertain:false")).toBeTruthy();

    // Synchronous retry() -> discardPending() -> retry() sends only one RPC and never re-retains.
    fireEvent.click(screen.getByRole("button", { name: "SaveB" }));
    expect(fake.sent).toHaveLength(6);
    fake.reply({ id: fake.sent[5]!.id, ok: false, status: 503 });
    const rdr = await screen.findByRole("button", { name: "RetryDiscardRetry" });
    fireEvent.click(rdr);
    expect(fake.sent).toHaveLength(7);
    fake.reply({ id: fake.sent[6]!.id, ok: false, status: 503 });
    await waitFor(() => expect(screen.getByText("pending:false")).toBeTruthy());
    expect(screen.getByText("uncertain:false")).toBeTruthy();
    expect(screen.getByText("err:none")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "SaveB" }));
    expect(fake.sent).toHaveLength(8);
    fake.reply({ id: fake.sent[7]!.id, ok: false, status: 503 });
    const retryTwice = await screen.findByRole("button", { name: "RetryTwiceSequentially" });
    fireEvent.click(retryTwice);
    expect(fake.sent).toHaveLength(9);
    fake.reply({
      id: fake.sent[8]!.id,
      ok: true,
      value: { result: { saved: true }, revision: 6, replayed: true },
    });
    await waitFor(() => expect(screen.getByText("uncertain:false")).toBeTruthy());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fake.sent).toHaveLength(9);

    fireEvent.click(screen.getByRole("button", { name: "SaveB" }));
    expect(fake.sent).toHaveLength(10);
    fake.reply({ id: fake.sent[9]!.id, ok: false, status: 503 });
    const retryTwiceRefused = await screen.findByRole("button", {
      name: "RetryTwiceSequentially",
    });
    fireEvent.click(retryTwiceRefused);
    expect(fake.sent).toHaveLength(11);
    fake.reply({
      id: fake.sent[10]!.id,
      ok: false,
      status: 409,
      error: { code: "closed", message: "Closed" },
    });
    await waitFor(() => expect(screen.getByText("err:409")).toBeTruthy());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fake.sent).toHaveLength(11);
    client.close();
  });
});

describe("dohc/ui and dohc/charts", () => {
  it("renders dashboard controls, keeps modal focus while typing, and traps Tab inside modal", () => {
    const onSelectRow = vi.fn();
    const onTab = vi.fn();

    function ModalHarness() {
      const [open, setOpen] = useState(true);
      const [text, setText] = useState("");
      return (
        <div>
          <Button onClick={() => setOpen(true)}>Outside</Button>
          <Modal open={open} title="Edit item" onClose={() => setOpen(false)}>
            <input type="hidden" value="secret" />
            <Field label="Merchant" htmlFor="modal-merchant">
              <Input
                id="modal-merchant"
                value={text}
                onChange={(event) => setText(event.target.value)}
              />
            </Field>
            <Button variant="primary">Save</Button>
            <fieldset disabled>
              <button type="button">DisabledFieldsetButton</button>
            </fieldset>
            <div style={{ display: "none" }}>
              <button type="button">HiddenAction</button>
            </div>
          </Modal>
        </div>
      );
    }

    render(
      <AppShell>
        <PageHeader
          eyebrow="Personal"
          title="Control Tower"
          subtitle="Spending and workouts"
          actions={<Button variant="primary">Add</Button>}
        />
        <Grid cols={3}>
          <StatCard
            label="Spent"
            value={formatCurrency(1240)}
            delta="-8%"
            tone="success"
            footer={<Sparkline values={[42]} ariaLabel="Single point" />}
          />
          <Card title="Budget">
            <ProgressBar
              value={1240}
              max={1000}
              target={800}
              label="Dining"
              valueLabel="$1,240 / $1,000"
            />
            <Badge tone="danger">Over target</Badge>
          </Card>
          <Card title="Quick form">
            <Stack gap={8}>
              <Select aria-label="Category" defaultValue="coffee">
                <option value="coffee">Coffee</option>
              </Select>
              <Checkbox label="Recurring" defaultChecked />
            </Stack>
          </Card>
        </Grid>
        <Callout tone="warning" title="Budget warning">
          Dining exceeded target.
        </Callout>
        <Tabs
          value="spending"
          onChange={onTab}
          items={[
            { id: "spending", label: "Spending", content: <p>Spending panel</p> },
            { id: "workouts", label: "Workouts", content: <p>Workouts panel</p> },
          ]}
        />
        <DataTable
          searchable
          rows={[
            { id: "1", name: "Espresso", amount: 6 },
            { id: "2", name: "Groceries", amount: 85 },
          ]}
          rowKey={(row) => row.id}
          onRowClick={onSelectRow}
          columns={[
            { key: "name", header: "Item", sortValue: (row) => row.name },
            {
              key: "amount",
              header: "Amount",
              align: "right",
              sortValue: (row) => row.amount,
              render: (row) => formatCurrency(row.amount),
            },
          ]}
        />
        <ModalHarness />
      </AppShell>,
    );

    expect(screen.getByRole("img", { name: "Single point" })).toBeTruthy();

    // Typing in modal input with inline onClose must NOT steal focus.
    const modalInput = screen.getByLabelText("Merchant");
    modalInput.focus();
    fireEvent.change(modalInput, { target: { value: "Blue" } });
    expect(document.activeElement).toBe(modalInput);

    // Tabbing from last visible modal focusable wraps to Close; Shift+Tab from Close skips hidden elements and lands on Save.
    const closeBtn = screen.getByRole("button", { name: "Close" });
    const saveBtn = screen.getByRole("button", { name: "Save" });
    saveBtn.focus();
    fireEvent.keyDown(window, { key: "Tab" });
    expect(document.activeElement).toBe(closeBtn);
    fireEvent.keyDown(window, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(saveBtn);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();

    // Tab keyboard navigation
    fireEvent.keyDown(screen.getByRole("tab", { name: "Spending" }), { key: "ArrowRight" });
    expect(onTab).toHaveBeenCalledWith("workouts");

    // Table search shows filtered empty state when nothing matches.
    const search = screen.getByRole("searchbox", { name: "Filter rows" });
    fireEvent.change(search, { target: { value: "zzzz" } });
    expect(screen.getByText("No matching rows")).toBeTruthy();
    fireEvent.change(search, { target: { value: "groc" } });
    fireEvent.click(screen.getByText("Groceries"));
    expect(onSelectRow).toHaveBeenCalledWith({ id: "2", name: "Groceries", amount: 85 });

    expect(formatNumber(1234)).toContain("1");
    expect(formatPercent(0.25)).toContain("25");
    expect(formatCompact(1500)).toBe(
      new Intl.NumberFormat(undefined, {
        notation: "compact",
        maximumFractionDigits: 1,
      }).format(1500),
    );
    expect(formatDate("2026-11-23")).toBe(
      new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(new Date(2026, 10, 23)),
    );
    expect(formatDate("2026-02-31")).toBe("2026-02-31");

    const progress = screen.getByRole("progressbar", { name: "Dining" });
    expect(progress.getAttribute("aria-valuenow")).toBe("1000");
    expect(progress.getAttribute("aria-valuetext")).toBe("$1,240 / $1,000");
    const targetMarker = progress.querySelector<HTMLElement>(".kit-progress-target");
    expect(targetMarker?.style.getPropertyValue("--kit-target-pct")).toBe("80%");

    const workoutsTab = screen.getByRole("tab", { name: "Workouts" });
    const workoutsPanelId = workoutsTab.getAttribute("aria-controls");
    expect(workoutsPanelId).toBeTruthy();
    const workoutsPanel = document.getElementById(workoutsPanelId!);
    expect(workoutsPanel?.getAttribute("role")).toBe("tabpanel");
    expect(workoutsPanel?.hidden).toBe(true);
  });

  it("serializes multi-Collection client.dataset(alias), useDatasetQuery, and useDatasetMutation messages", async () => {
    const channel = new MessageChannel();
    const seen: Array<Record<string, unknown>> = [];
    channel.port1.onmessage = (event: MessageEvent) => {
      const msg = event.data as Record<string, unknown>;
      seen.push(msg);
      if (msg.op === "backend.invoke") {
        channel.port1.postMessage({
          id: msg.id,
          ok: true,
          value: {
            result: { dataset: msg.dataset ?? null, op: msg.operation },
            revision: 3,
            replayed: false,
          },
        });
      } else if (msg.op === "backend.upload") {
        channel.port1.postMessage({
          id: msg.id,
          ok: true,
          value: {
            file: {
              fileId: "file_1",
              name: String(msg.name),
              contentType: String(msg.contentType),
              byteLength: 4,
              sha256: "a".repeat(64),
            },
            replayed: false,
          },
        });
      }
    };
    channel.port1.start();

    const client = createAppClient({ port: channel.port2 });
    try {
      const expensesA = client.dataset("expenses");
      const expensesB = client.dataset("expenses");
      expect(expensesA).toBe(expensesB);
      expect(() => client.dataset("BadAlias")).toThrow(/alias/i);
      expect(() => client.dataset("prototype")).toThrow(/alias/i);

      expensesA.close();
      expect(await expensesA.read("list")).toEqual({ dataset: "expenses", op: "list" });

      const sneakyUpload = {
        name: "receipt.txt",
        contentType: "text/plain",
        bytes: new Uint8Array([100, 97, 116, 97]),
        dataset: "workouts",
      };
      await expensesA.upload(sneakyUpload, "up-scoped");
      await client.upload(sneakyUpload, "up-root");
      const uploads = seen.filter((msg) => msg.op === "backend.upload");
      expect(uploads[0]?.dataset).toBe("expenses");
      expect(Object.hasOwn(uploads[1]!, "dataset")).toBe(false);

      function MultiHarness() {
        const q1 = useDatasetQuery<{ dataset: string | null; op: string }>(
          "list",
          {},
          { dataset: "expenses" },
        );
        const q2 = useDatasetQuery<{ dataset: string | null; op: string }>(
          "list",
          {},
          { dataset: "workouts" },
        );
        const addWorkout = useDatasetMutation<{ minutes: number }, { dataset: string | null }>(
          "create",
          { dataset: "workouts" },
        );
        const badQuery = useDatasetQuery("list", {}, { dataset: "Bad Alias" });
        const badMutate = useDatasetMutation("create", { dataset: "Bad Alias" });
        return (
          <div>
            <p data-testid="q1">{q1.data ? `${q1.data.dataset}:${q1.data.op}` : "loading"}</p>
            <p data-testid="q2">{q2.data ? `${q2.data.dataset}:${q2.data.op}` : "loading"}</p>
            <p data-testid="bad-q">{badQuery.error ? String(badQuery.error.status) : "ok"}</p>
            <p data-testid="bad-m">{badMutate.error ? String(badMutate.error.status) : "ok"}</p>
            <button type="button" onClick={() => void addWorkout.mutate({ minutes: 30 })}>
              Add workout
            </button>
            <button
              type="button"
              onClick={() => {
                void badMutate.mutate({}).catch(() => {});
              }}
            >
              Bad mutate
            </button>
          </div>
        );
      }

      render(
        <AppProvider client={client}>
          <MultiHarness />
        </AppProvider>,
      );

      await waitFor(() => {
        expect(screen.getByTestId("q1").textContent).toBe("expenses:list");
        expect(screen.getByTestId("q2").textContent).toBe("workouts:list");
        expect(screen.getByTestId("bad-q").textContent).toBe("400");
      });

      fireEvent.click(screen.getByRole("button", { name: "Add workout" }));
      fireEvent.click(screen.getByRole("button", { name: "Bad mutate" }));
      await waitFor(() => {
        expect(seen.some((msg) => msg.operation === "create" && msg.dataset === "workouts")).toBe(
          true,
        );
        expect(screen.getByTestId("bad-m").textContent).toBe("400");
      });
    } finally {
      client.close();
      channel.port1.close();
    }
  });

  it("auto-refreshes live useDatasetQuery without flashing loading, skips stale revisions, coalesces bursts, and respects live: false", async () => {
    const fake = makeFakePort();
    const client = createAppClient({ port: fake.port });
    const loadingHistory: boolean[] = [];

    function Dashboard() {
      const expenses = useDatasetQuery<{ count: number }>(
        "listExpenses",
        {},
        { dataset: "expenses" },
      );
      const workouts = useDatasetQuery<{ count: number }>(
        "listWorkouts",
        {},
        { dataset: "workouts" },
      );
      const snapshot = useDatasetQuery<{ count: number }>(
        "listExpenses",
        { snap: true },
        { dataset: "expenses", live: false },
      );
      loadingHistory.push(expenses.loading);
      return (
        <div>
          <span data-testid="exp">
            {expenses.data ? `${expenses.data.count}@${expenses.revision}` : "none"}
          </span>
          <span data-testid="wrk">
            {workouts.data ? `${workouts.data.count}@${workouts.revision}` : "none"}
          </span>
          <span data-testid="snap">
            {snapshot.data ? `${snapshot.data.count}@${snapshot.revision}` : "none"}
          </span>
        </div>
      );
    }

    render(
      <AppProvider client={client}>
        <Dashboard />
      </AppProvider>,
    );

    expect(fake.sent).toHaveLength(3);
    expect(fake.sent.every((msg) => msg.readOnly === true)).toBe(true);
    for (const msg of fake.sent) {
      fake.reply({
        id: msg.id,
        ok: true,
        value: { result: { count: 1 }, revision: 2, replayed: false },
      });
    }
    await waitFor(() => {
      expect(screen.getByTestId("exp").textContent).toBe("1@2");
      expect(screen.getByTestId("wrk").textContent).toBe("1@2");
      expect(screen.getByTestId("snap").textContent).toBe("1@2");
    });

    loadingHistory.length = 0;

    fake.reply({ kind: "dataset.changed", dataset: "expenses", revision: 2 });
    await Promise.resolve();
    await Promise.resolve();
    expect(fake.sent).toHaveLength(3);

    fake.reply({ kind: "dataset.changed", dataset: "expenses", revision: 3 });
    fake.reply({ kind: "dataset.changed", dataset: "expenses", revision: 4 });
    fake.reply({ kind: "dataset.changed", dataset: "expenses", revision: 5 });
    await waitFor(() => expect(fake.sent).toHaveLength(4));
    expect(fake.sent[3]!.dataset).toBe("expenses");
    expect(fake.sent[3]!.operation).toBe("listExpenses");
    expect(fake.sent[3]!.readOnly).toBe(true);
    expect(loadingHistory.every((value) => value === false)).toBe(true);

    fake.reply({ kind: "dataset.changed", dataset: "expenses", revision: 6 });
    fake.reply({ kind: "dataset.changed", dataset: "expenses", revision: 7 });
    fake.reply({
      id: fake.sent[3]!.id,
      ok: true,
      value: { result: { count: 5 }, revision: 5, replayed: false },
    });
    await waitFor(() => expect(fake.sent).toHaveLength(5));
    fake.reply({
      id: fake.sent[4]!.id,
      ok: true,
      value: { result: { count: 7 }, revision: 7, replayed: false },
    });
    await waitFor(() => expect(screen.getByTestId("exp").textContent).toBe("7@7"));

    expect(loadingHistory.every((value) => value === false)).toBe(true);
    expect(screen.getByTestId("wrk").textContent).toBe("1@2");
    expect(screen.getByTestId("snap").textContent).toBe("1@2");
    client.close();
  });

  it("cancels queued superseded useDatasetQuery requests on rapid scope changes and surfaces structured 429 details", async () => {
    const fake = makeFakePort();
    const client = createAppClient({ port: fake.port, maxInFlight: 2 });

    function MultiFilterView({ filter }: { filter: string }) {
      const a = useDatasetQuery<{ filter: string }>("rollups", { filter });
      const b = useDatasetQuery<{ filter: string }>("corr", { filter });
      const c = useDatasetQuery<{ filter: string }>("outliers", { filter });
      return (
        <div>
          <span data-testid="a">{a.data?.filter ?? a.error?.message ?? "loading"}</span>
          <span data-testid="b">{b.data?.filter ?? b.error?.message ?? "loading"}</span>
          <span data-testid="c">{c.data?.filter ?? c.error?.message ?? "loading"}</span>
        </div>
      );
    }

    const { rerender } = render(
      <AppProvider client={client}>
        <MultiFilterView filter="7d" />
      </AppProvider>,
    );
    expect(fake.sent).toHaveLength(2);
    const initialIds = fake.sent.map((m) => m.id);

    rerender(
      <AppProvider client={client}>
        <MultiFilterView filter="30d" />
      </AppProvider>,
    );
    rerender(
      <AppProvider client={client}>
        <MultiFilterView filter="90d" />
      </AppProvider>,
    );

    for (const id of initialIds) {
      fake.reply({
        id,
        ok: true,
        value: { result: { filter: "7d" }, revision: 1, replayed: false },
      });
    }
    await waitFor(() => expect(fake.sent).toHaveLength(4));
    const afterInitial = fake.sent.slice(2);
    expect(afterInitial.every((m) => (m.input as { filter: string }).filter === "90d")).toBe(true);

    fake.reply({
      id: fake.sent[2]!.id,
      ok: true,
      value: { result: { filter: "90d" }, revision: 2, replayed: false },
    });
    await waitFor(() => expect(fake.sent).toHaveLength(5));
    expect((fake.sent[4]!.input as { filter: string }).filter).toBe("90d");
    fake.reply({
      id: fake.sent[3]!.id,
      ok: false,
      status: 429,
      error: {
        code: "rate_limited",
        message:
          "Rate limit reached: 30 of 30 backend requests used in the 60 s burst window. Try again in 2 s.",
        retryAfterMs: 2000,
      },
    });
    fake.reply({
      id: fake.sent[4]!.id,
      ok: true,
      value: { result: { filter: "90d" }, revision: 2, replayed: false },
    });
    await waitFor(() => {
      expect(screen.getByTestId("a").textContent).toBe("90d");
      expect(screen.getByTestId("b").textContent).toContain("30 of 30 backend requests");
      expect(screen.getByTestId("c").textContent).toBe("90d");
    });
    expect(new AppBackendError(429).message).toContain("Rate limit reached");
    client.close();
  });

  it("reads every page of a cursor-paged operation and rereads them on a live change", async () => {
    const fake = makeFakePort();
    const client = createAppClient({ port: fake.port });
    const loadingHistory: boolean[] = [];
    type Page = { assets: string[]; nextCursor: { id: string } | null };
    const page = (index: number, assets: string[], nextCursor: Page["nextCursor"], revision = 4) =>
      fake.reply({
        id: fake.sent[index]!.id,
        ok: true,
        value: { result: { assets, nextCursor }, revision, replayed: false },
      });

    function Gallery() {
      const pages = useDatasetPages<Page>("listAssets", { code: "spring" });
      loadingHistory.push(pages.loading);
      return (
        <span data-testid="assets">
          {pages.data
            ? `${pages.data.flatMap((item) => item.assets).join(",")}@${pages.revision}`
            : "none"}
        </span>
      );
    }

    render(
      <AppProvider client={client}>
        <Gallery />
      </AppProvider>,
    );
    expect(fake.sent[0]!.input).toEqual({ code: "spring" });
    page(0, ["a", "b"], { id: "b" });
    await waitFor(() => expect(fake.sent).toHaveLength(2));
    expect(fake.sent[1]!.input).toEqual({ code: "spring", after: { id: "b" } });
    expect(fake.sent[1]!.readOnly).toBe(true);
    expect(screen.getByTestId("assets").textContent).toBe("none");
    page(1, ["c"], { id: "c" });
    await waitFor(() => expect(fake.sent).toHaveLength(3));
    expect(fake.sent[2]!.input).toEqual({ code: "spring", after: { id: "c" } });
    page(2, ["d"], null);
    await waitFor(() => expect(screen.getByTestId("assets").textContent).toBe("a,b,c,d@4"));

    loadingHistory.length = 0;
    fake.reply({ kind: "dataset.changed", dataset: "main", revision: 5 });
    await waitFor(() => expect(fake.sent).toHaveLength(4));
    expect(fake.sent[3]!.input).toEqual({ code: "spring" });
    page(3, ["a"], { id: "a" }, 5);
    await waitFor(() => expect(fake.sent).toHaveLength(5));
    page(4, ["e"], null, 5);
    await waitFor(() => expect(screen.getByTestId("assets").textContent).toBe("a,e@5"));
    expect(loadingHistory.every((value) => value === false)).toBe(true);
    client.close();
  });

  it("sends host.copy and host.print immediately ahead of queued backend calls and parses 413/429 host errors", async () => {
    const fake = makeFakePort();
    const client = createAppClient({ port: fake.port, maxInFlight: 1 });

    const slowRead = client.read("slow");
    const queuedRead = client.read("queued");
    expect(fake.sent).toHaveLength(1);

    const copyPromise = client.copyText!("SEAT-KEY-42");
    expect(fake.sent).toHaveLength(2);
    expect(Object.keys(fake.sent[1]!).sort()).toEqual(["id", "op", "text"]);
    expect(fake.sent[1]!.op).toBe("host.copy");
    fake.reply({ id: fake.sent[1]!.id, ok: true, value: { copied: true } });
    await expect(copyPromise).resolves.toBeUndefined();

    const printPromise = client.print!({ height: 2400 });
    expect(fake.sent).toHaveLength(3);
    expect(Object.keys(fake.sent[2]!).sort()).toEqual(["height", "id", "op"]);
    expect(fake.sent[2]!.op).toBe("host.print");
    fake.reply({ id: fake.sent[2]!.id, ok: true, value: { printed: true } });
    await expect(printPromise).resolves.toBeUndefined();

    const bigCopy = client.copyText!("x".repeat(70_000));
    fake.reply({
      id: fake.sent[3]!.id,
      ok: false,
      status: 413,
      error: {
        code: "payload_too_large",
        message: "Clipboard text exceeded its limit of 65536 bytes (used 70000 bytes).",
      },
    });
    await expect(bigCopy).rejects.toMatchObject({
      status: 413,
      message: "Clipboard text exceeded its limit of 65536 bytes (used 70000 bytes).",
    });

    await expect(client.print!({ height: 0 })).rejects.toMatchObject({ status: 400 });

    fake.reply({
      id: fake.sent[0]!.id,
      ok: true,
      value: { result: "ok", revision: 1, replayed: false },
    });
    await expect(slowRead).resolves.toBe("ok");
    await waitFor(() => expect(fake.sent).toHaveLength(5));
    fake.reply({
      id: fake.sent[4]!.id,
      ok: true,
      value: { result: "q", revision: 1, replayed: false },
    });
    await expect(queuedRead).resolves.toBe("q");
    client.close();
  });

  it("asks the owner's agent with or without text, and opens a file from the app's folder", async () => {
    const fake = makeFakePort();
    const client = createAppClient({ port: fake.port });
    const check = client.askAgent!();
    expect(fake.sent[0]).toEqual({ id: expect.any(String), op: "host.askAgent" });
    fake.reply({ id: fake.sent[0]!.id, ok: true, value: "ready" });
    await expect(check).resolves.toBe("ready");
    const sent = client.askAgent!({ text: "Tock needs help." });
    expect(fake.sent[1]).toEqual({
      id: expect.any(String),
      op: "host.askAgent",
      text: "Tock needs help.",
    });
    fake.reply({ id: fake.sent[1]!.id, ok: true, value: "sent" });
    await expect(sent).resolves.toBe("sent");
    const odd = client.askAgent!({ text: "x" });
    fake.reply({ id: fake.sent[2]!.id, ok: true, value: "maybe" });
    await expect(odd).resolves.toBe("unavailable");
    const long = client.askAgent!({ text: "x".repeat(2001) });
    const message =
      "An agent message exceeded its limit of 2000 characters (used 2001 characters).";
    fake.reply({
      id: fake.sent[3]!.id,
      ok: false,
      status: 413,
      error: { code: "payload_too_large", message },
    });
    await expect(long).rejects.toMatchObject({ status: 413, message });
    const opened = client.openFile!({ path: "notes/day-1.md" });
    expect(fake.sent[4]).toEqual({
      id: expect.any(String),
      op: "host.openFile",
      path: "notes/day-1.md",
    });
    fake.reply({ id: fake.sent[4]!.id, ok: true, value: true });
    await expect(opened).resolves.toBe(true);
    await expect(client.openFile!({ path: "" })).resolves.toBe(false);
    client.close();
  });

  it("shows a share-link visitor's sign-in, and that hosts without one can't sign anyone in", async () => {
    function Who() {
      const { user, canSignIn, signIn, signOut } = useAppUser();
      if (user === undefined) return <p>Loading</p>;
      return user ? (
        <button onClick={() => void signOut()}>{user.email}</button>
      ) : (
        <button onClick={() => void signIn()}>{canSignIn ? "Sign in" : "No sign-in"}</button>
      );
    }
    const visit = async (value: unknown) => {
      const fake = makeFakePort();
      const client = createAppClient({ port: fake.port });
      render(
        <AppProvider client={client}>
          <Who />
        </AppProvider>,
      );
      screen.getByText("Loading");
      await waitFor(() =>
        expect(fake.sent[0]).toEqual({ id: expect.any(String), op: "host.appUser" }),
      );
      fake.reply({ id: fake.sent[0]!.id, ok: true, value });
      return fake;
    };
    const visitor = await visit({ user: null });
    fireEvent.click(await screen.findByText("Sign in"));
    expect(visitor.sent[1]).toEqual({ id: expect.any(String), op: "host.signIn" });
    cleanup();
    const signedIn = await visit({ user: { appUserId: "u1", email: "ada@example.test" } });
    fireEvent.click(await screen.findByText("ada@example.test"));
    expect(signedIn.sent[1]).toEqual({ id: expect.any(String), op: "host.signOut" });
    cleanup();
    await visit(null);
    await screen.findByText("No sign-in");
  });
});
