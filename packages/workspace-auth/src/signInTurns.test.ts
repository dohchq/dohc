import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { UnauthorizedError } from "./session";
import { createSignInTurns } from "./signInTurns";

class Busy extends Error {
  constructor(readonly behind?: unknown) {
    super("busy");
  }
}
const COOKIE = "better-auth.session_token";
/** A well-formed session token that starts with `name`. */
const token = (name: string) => name.replaceAll("-", "0").padEnd(32, "x");
const settled = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

/** `sessions` maps a token to its account. Every check waits until the test finishes it. */
function fixture(sessions: Record<string, string> = {}) {
  const lookups: { tokens: string[]; answer(): void; fail(error: Error): void }[] = [];
  const running: { name: string; finish(): void; fail(error: unknown): void }[] = [];
  const order: string[] = [];
  let holdLookups = false;
  const query = vi.fn(
    ({ values }: { values: [string[]] }) =>
      new Promise((resolve, reject) => {
        const [tokens] = values;
        const lookup = {
          tokens,
          answer: () =>
            resolve({
              rows: tokens.flatMap((value) =>
                sessions[value] ? [{ token: value, userId: sessions[value] }] : [],
              ),
            }),
          fail: reject,
        };
        lookups.push(lookup);
        if (!holdLookups) lookup.answer();
      }),
  );
  const turns = createSignInTurns({
    pool: { query } as never,
    sessionCookie: COOKIE,
    busy: (cause) => new Busy(cause),
  });
  const check = (name: string) => () => {
    order.push(name);
    return new Promise<string>((resolve, reject) =>
      running.push({ name, finish: () => resolve(name), fail: reject }),
    );
  };
  const request = (headers: Record<string, string>, signal?: AbortSignal) =>
    new Request("https://relay.test/", { headers, ...(signal ? { signal } : {}) });
  const send = (
    name: string,
    headers: Record<string, string>,
    signal?: AbortSignal,
    session?: string,
  ) => {
    const answer = turns
      .forRequest(request(headers, signal), async () => {
        await check(name)();
        const id = session && sessions[session];
        return id ? { user: { id } } : null;
      })
      .then(() => name);
    answer.catch(() => {});
    return answer;
  };
  return {
    turns,
    lookups,
    order,
    running,
    query,
    check,
    request,
    send,
    bearer: (name: string, value: string, signal?: AbortSignal) =>
      send(name, { authorization: `Bearer ${value}` }, signal, value),
    /** Fills every place, so what follows has to wait. */
    async fill() {
      for (let i = 0; i < 6; i++) this.bearer("first", token("first"));
      await settled();
    },
    async finishOne() {
      running.shift()!.finish();
      await settled();
    },
    holdLookups: (hold: boolean) => (holdLookups = hold),
  };
}

it("gives each account a turn, however many requests or sign-ins one of them has waiting", async () => {
  const f = fixture({ [token("a1")]: "a", [token("a2")]: "a", [token("b")]: "b" });
  await f.fill();
  for (let i = 0; i < 50; i++) f.bearer("a", token(i % 2 ? "a1" : "a2"));
  await settled();
  for (let i = 0; i < 3; i++) f.bearer("b", token("b"));
  await settled();
  for (let i = 0; i < 8; i++) await f.finishOne();
  expect(f.order.slice(6)).toEqual(["a", "b", "a", "b", "a", "b", "a", "a"]);
});

it("keeps made-up sign-ins in one short line, and serves the accounts beside it", async () => {
  const f = fixture({ [token("b")]: "b" });
  await f.fill();
  let refused = 0;
  for (let i = 0; i < 200; i++) void f.bearer("made up", token(`m${i}`)).catch(() => refused++);
  await settled();
  const junk = f.bearer("made up", "not-a-token");
  f.bearer("b", token("b"));
  f.bearer("b", token("b"));
  await settled();
  for (let i = 0; i < 4; i++) await f.finishOne();
  expect(f.order.slice(6)).toEqual(["made up", "b", "made up", "b"]);
  await expect(junk).rejects.toBeInstanceOf(Busy);
  expect(refused).toBe(200 - 16);
  // A value no session token could be never reaches the shared lookup.
  expect(f.lookups.flatMap(({ tokens }) => tokens)).not.toContain("not-a-token");
});

it("refuses past an account's own line, and the longest line's last request past every line", async () => {
  const f = fixture(
    Object.fromEntries(Array.from({ length: 10 }, (_, i) => [token(`t${i}z`), `account ${i}`])),
  );
  await f.fill();
  const outcomes = new Map<string, number>();
  const send = (account: number) =>
    void f
      .bearer(`${account}`, token(`t${account}z`))
      .catch(() => outcomes.set(`${account}`, (outcomes.get(`${account}`) ?? 0) + 1));
  for (let i = 0; i < 256; i++) send(0);
  await settled();
  send(0);
  await settled();
  expect(Object.fromEntries(outcomes)).toEqual({ 0: 1 });
  // Seven more full lines reach the 2,048 the server holds. A newcomer then costs the longest line one.
  for (let account = 1; account < 8; account++) {
    for (let i = 0; i < 256; i++) send(account);
    await settled();
  }
  expect(Object.fromEntries(outcomes)).toEqual({ 0: 1 });
  send(8);
  await settled();
  expect([...outcomes.values()].reduce((sum, count) => sum + count)).toBe(2);
  expect(outcomes.has("8")).toBe(false);
});

it("gives up a place when its request is cancelled or has waited five seconds", async () => {
  const f = fixture({ [token("a")]: "a" });
  await f.fill();
  const controller = new AbortController();
  const inLine = f.bearer("cancelled", token("a"), controller.signal);
  await settled();
  f.holdLookups(true);
  const looking = f.bearer("cancelled", token("late"), controller.signal);
  const slow = f.bearer("slow", token("a"));
  await settled();
  const reason = new Error("the client left");
  controller.abort(reason);
  await expect(inLine).rejects.toBe(reason);
  await expect(looking).rejects.toBe(reason);
  await expect(f.bearer("already gone", token("a"), controller.signal)).rejects.toBe(reason);
  const expired = expect(slow).rejects.toBeInstanceOf(Busy);
  await vi.advanceTimersByTimeAsync(5_000);
  await expired;
  // Nothing is left waiting, so once the lookup answers and a place frees, the next check starts at once.
  f.lookups.at(-1)!.answer();
  await settled();
  await f.finishOne();
  f.bearer("next", token("a"));
  await settled();
  expect(f.order.slice(6)).toEqual(["next"]);
});

it("calls a check that fails busy, one that is refused unauthorized, and frees its place either way", async () => {
  const f = fixture();
  const failed = f.bearer("failed", token("a"));
  const refused = f.bearer("refused", token("a"));
  await settled();
  const lost = new Error("the connection was lost");
  f.running[0]!.fail(lost);
  f.running[1]!.fail(Object.assign(new Error("UNAUTHORIZED"), { statusCode: 401 }));
  await expect(failed).rejects.toMatchObject({ behind: lost });
  await expect(refused).rejects.toBeInstanceOf(UnauthorizedError);
  await f.fill();
  expect(f.order).toHaveLength(8);
});
