// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
  AppBackendError,
  AppProvider,
  createAppClient,
  isAppBackendError,
  mutationKey,
  useAppUser,
  useDatasetMutation,
  useDatasetQuery,
} from "./app";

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
