import { afterEach, expect, it } from "vitest";
import { APP_BACKEND_CATCH_UP_HEADER } from "@dohc/security-contract/app-backend";
import { id, startTestRelay } from "./serverCollectionsTestRelay";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function ownerOverSocket() {
  const relay = await startTestRelay();
  cleanups.push(() => relay.close());
  await relay.activate();
  return relay.computer();
}

it("shows a change whose journal the copy did not apply, in the read just after it", async () => {
  const owner = await ownerOverSocket();
  const rename = (name: string) => owner.write(id(7), { id: 1, name });
  // A read shows the kept copy at once, and the copy shows the change once an
  // update brings it in, which it says.
  const shows = async (name: string) => {
    for (;;) {
      const next = owner.updated(id(1));
      const { result } = await owner.read();
      if ((result as Array<{ name: string }>)[0]?.name === name) return;
      await next;
    }
  };
  await owner.write(id(5), { values: { [id(4)]: "First" } });
  await rename("a");
  await shows("a");

  // A server that leaves the journal out, as it does for one too large to carry.
  owner.intercept((headers, go) => {
    headers.delete(APP_BACKEND_CATCH_UP_HEADER);
    return go();
  });
  await rename("b");
  await shows("b");

  // The server commits the change, and its answer is lost.
  owner.intercept(async (_headers, go) => {
    await go();
    throw new TypeError("fetch failed");
  });
  await expect(rename("c")).rejects.toThrow("could not reach");
  await shows("c");

  // An earlier change's journal arrives after a later change went out.
  let reached!: () => void, release!: () => void;
  const committed = new Promise<void>((resolve) => (reached = resolve)),
    held = new Promise<void>((resolve) => (release = resolve));
  owner.intercept(async (_headers, go) => {
    const response = await go();
    reached();
    await held;
    return response;
  });
  const earlier = rename("d");
  await committed;
  owner.intercept((headers, go) => {
    headers.delete(APP_BACKEND_CATCH_UP_HEADER);
    return go();
  });
  await rename("e");
  release();
  await earlier;
  await shows("e");

  // An earlier change reaches the server after a later one has committed and confirmed.
  let entered!: () => void, send!: () => void;
  const waiting = new Promise<void>((resolve) => (entered = resolve)),
    sent = new Promise<void>((resolve) => (send = resolve));
  owner.intercept(async (headers, go) => {
    headers.delete(APP_BACKEND_CATCH_UP_HEADER);
    entered();
    await sent;
    return go();
  });
  const late = rename("f");
  await waiting;
  await rename("g");
  send();
  await late;
  await shows("f");
}, 60_000);
