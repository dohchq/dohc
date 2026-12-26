import { strict as assert } from "node:assert";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { available, MemoryHistory } from "./fixture";
import { TestSender } from "./sender";
import { contender } from "./contender";
import type { Pair } from "./source";

// The parent supplies only its fresh disposable pair. No SQLite cleanup runs
// between the selected boundary and process death.
const { pair, phase, scenario } = JSON.parse(readFileSync(0, "utf8")) as {
  pair: Pair;
  phase: string;
  scenario: string;
};
pair.key = Buffer.from(pair.key);
pair.volume.available = available;
pair.volume.syncDirectory = () => {};
const remote = new MemoryHistory(pair);
const recovering = scenario === "recover";
let armed = recovering;
let hits = 0;
if (recovering) {
  const history = JSON.parse(
    readFileSync(join(pair.volume.directory, "..", "history.json"), "utf8"),
  ) as [string, string][];
  for (const [name, data] of history) remote.objects.set(name, Buffer.from(data, "base64"));
}
function exit() {
  writeFileSync(
    join(pair.volume.directory, "..", recovering ? "recovered.json" : "history.json"),
    JSON.stringify([...remote.objects].map(([name, value]) => [name, value.toString("base64")])),
    { flag: "wx" },
  );
  process.exit(91);
}
pair.cut = (at) => {
  if (phase === "close-stage" && at === "backup") throw new Error("primary backup failure");
  if (phase === "close-main" && at === "checkpoint") throw new Error("handoff failure");
  if (phase.startsWith("close-") && at === phase) throw new Error("forced close failure");
  if (armed && at === phase && ++hits === (scenario === "multi" ? 2 : 1)) exit();
};
if (phase.startsWith("close-")) {
  if (phase === "close-main") {
    await assert.rejects(TestSender.open(pair, remote), (error: unknown) => {
      assert(error instanceof AggregateError);
      assert.match(error.errors[0].message, /handoff failure/);
      assert.match(error.errors[1].message, /forced close/);
      return true;
    });
  } else if (phase === "close-stage" || phase === "close-backup") {
    await assert.rejects(TestSender.open(pair, remote), (error: unknown) => {
      assert(error instanceof AggregateError);
      const messages = (e: unknown): string[] =>
        e instanceof AggregateError ? e.errors.flatMap(messages) : [String(e)];
      const all = messages(error);
      if (phase === "close-stage") assert.match(all[0]!, /primary backup failure/);
      assert(all.some((message) => message.includes("forced close failure")));
      return true;
    });
  } else {
    const sender = await TestSender.open(pair, remote);
    await assert.rejects(sender.close(), /forced close/);
    assert(sender.source.store.side.isOpen);
  }
  assert.equal(contender(pair.lock), "busy");
  exit();
} else {
  const sender = await TestSender.open(pair, remote, { addition: 32768 });
  assert(!recovering, "recovery interruption missed");
  armed = true;
  if (scenario === "prefix") {
    armed = false;
    const sending = Promise.withResolvers<void>();
    remote.before = async () => {
      sending.resolve();
      await new Promise(() => {});
    };
    sender.append(Buffer.of(9));
    await sending.promise;
    armed = true;
    sender.append(Buffer.alloc(65536, 3));
    throw Error("prefix interruption missed");
  }
  if (phase === "safety") {
    const sending = Promise.withResolvers<void>();
    remote.before = async () => {
      sending.resolve();
      await new Promise(() => {});
    };
    sender.append(Buffer.alloc(65536, 3));
    await sending.promise;
    sender.append(Buffer.of(4), true);
    exit();
  }
  if (scenario === "explicit") sender.requestFull();
  else if (scenario === "multi") sender.append(Buffer.alloc(8 * 1024 * 1024 + 65536, 3));
  else if (scenario === "protected") sender.append(Buffer.alloc(65536, 3));
  else sender.append(Buffer.of(2));
  await sender.saved();
  throw new Error("The requested interruption was missed.");
}
