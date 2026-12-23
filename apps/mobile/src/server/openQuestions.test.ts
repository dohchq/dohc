import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ServerError, type ServerClient } from "./client";
import { createOpenQuestions, OPEN_QUESTIONS_RECHECK_MS } from "./openQuestions";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const question = { workspaceId: "w1", threadId: "t1", messageId: "q1", askedAtMs: 1 };

function harness() {
  const asked: {
    answer(body: unknown): Promise<void>;
    fail(error: unknown): Promise<void>;
    signal: AbortSignal;
  }[] = [];
  let signedIn = true;
  const client = {
    send: (
      _method: string,
      path: string,
      read: (body: unknown) => unknown,
      _body: unknown,
      options: { signal: AbortSignal },
    ) => {
      expect(path).toBe("/sync/account/open-questions");
      return new Promise((resolve, reject) => {
        const settled = () => vi.advanceTimersByTimeAsync(0).then(() => undefined);
        asked.push({
          signal: options.signal,
          answer(body) {
            const value = read(body);
            if (value === null) reject(new ServerError("invalid", 200));
            else resolve(value);
            return settled();
          },
          fail(error) {
            reject(error);
            return settled();
          },
        });
      });
    },
  } as unknown as ServerClient;
  const store = createOpenQuestions({ signIn: { client, isCurrent: () => signedIn } });
  return { store, asked, signOut: () => void (signedIn = false) };
}
const listed = (questions: unknown[], truncated = false) => ({ ok: true, questions, truncated });

it("reads only while wanted, again every so often, and holds nothing once released", async () => {
  const { store, asked } = harness();
  expect(asked).toHaveLength(0);
  const release = store.want();
  const other = store.want();
  expect(asked).toHaveLength(1);
  await asked[0]!.answer(listed([question]));
  expect(store.state()).toMatchObject({ questions: [question], confirmed: true });
  await vi.advanceTimersByTimeAsync(OPEN_QUESTIONS_RECHECK_MS);
  expect(asked).toHaveLength(2);
  // The list stays confirmed while it's read again.
  expect(store.state().confirmed).toBe(true);
  release();
  release();
  expect(asked[1]!.signal.aborted).toBe(false);
  other();
  // One screen opening over another takes the list as it is.
  const over = store.want();
  await vi.advanceTimersByTimeAsync(2_000);
  expect(asked).toHaveLength(2);
  expect(asked[1]!.signal.aborted).toBe(false);
  over();
  await vi.advanceTimersByTimeAsync(2_000);
  expect(asked[1]!.signal.aborted).toBe(true);
  expect(store.state()).toMatchObject({ questions: [], confirmed: false, asOf: 0 });
  await vi.advanceTimersByTimeAsync(OPEN_QUESTIONS_RECHECK_MS * 3);
  expect(asked).toHaveLength(2);
});

it("lands only the latest read, whose number says what it holds", async () => {
  const { store, asked } = harness();
  store.want();
  const number = store.reread();
  await asked[0]!.answer(listed([question]));
  expect(store.state().asOf).toBe(0);
  await asked[1]!.answer(listed([], true));
  expect(store.state()).toMatchObject({ asOf: number, truncated: true, confirmed: true });
});

it("is unconfirmed after a failed read and keeps trying, and says when the server has no such list", async () => {
  const { store, asked } = harness();
  store.want();
  await asked[0]!.answer(listed([question]));
  store.reread();
  await asked[1]!.fail(new ServerError("offline"));
  expect(store.state()).toMatchObject({
    questions: [question],
    confirmed: false,
    problem: "offline",
  });
  await vi.advanceTimersByTimeAsync(OPEN_QUESTIONS_RECHECK_MS);
  await asked[2]!.answer({ ok: true, questions: [{ ...question, messageId: "" }] });
  expect(store.state()).toMatchObject({ confirmed: false, problem: "invalid" });
  store.reread();
  await asked[3]!.fail(new ServerError("not-found", 404));
  expect(store.state()).toMatchObject({ questions: [], confirmed: false, unsupported: true });
});

it("stops in the background, reads on return, and lands nothing after the sign-in ends", async () => {
  const { store, asked, signOut } = harness();
  store.want();
  await asked[0]!.answer(listed([question]));
  store.pause();
  expect(store.state().confirmed).toBe(false);
  store.reread();
  await vi.advanceTimersByTimeAsync(OPEN_QUESTIONS_RECHECK_MS * 2);
  expect(asked).toHaveLength(1);
  store.resume();
  expect(asked).toHaveLength(2);
  signOut();
  await asked[1]!.answer(listed([]));
  expect(store.state()).toMatchObject({ questions: [question], confirmed: false });
});

it("reads again after a moment in the background, whichever goes first, the app or its screen", async () => {
  for (const screenFirst of [false, true]) {
    const { store, asked } = harness();
    const release = store.want();
    await asked[0]!.answer(listed([question]));
    const away = [() => store.pause(), release];
    for (const step of screenFirst ? [...away].reverse() : away) step();
    await vi.advanceTimersByTimeAsync(300);
    const back = [() => store.resume(), () => void store.want()];
    for (const step of back) step();
    expect(asked).toHaveLength(2);
    await asked[1]!.answer(listed([]));
    expect(store.state()).toMatchObject({ questions: [], confirmed: true });
    await vi.advanceTimersByTimeAsync(OPEN_QUESTIONS_RECHECK_MS);
    expect(asked).toHaveLength(3);
  }
});
