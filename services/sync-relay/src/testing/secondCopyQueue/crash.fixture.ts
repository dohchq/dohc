import { strict as assert } from "node:assert";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { available, MemoryHistory } from "./fixture";
import { TestSender } from "./sender";
import { contender } from "./contender";
import type { Pair } from "./source";

// The parent supplies only its fresh disposable pair. No SQLite cleanup runs
// between the selected boundary and process death.
const { pair, phase } = JSON.parse(readFileSync(0, "utf8")) as { pair: Pair; phase: string };
pair.key = Buffer.from(pair.key);
pair.volume.available = available;
pair.volume.syncDirectory = () => {};
const remote = new MemoryHistory(pair);
let armed = false;
function exit() {
  writeFileSync(
    join(pair.volume.directory, "..", "history.json"),
    JSON.stringify([...remote.objects].map(([name, value]) => [name, value.toString("base64")])),
    { flag: "wx" },
  );
  process.exit(91);
}
pair.cut = (at) => {
  if (phase === "close-main" && at === "checkpoint") throw new Error("handoff failure");
  if (phase.startsWith("close-") && at === phase) throw new Error("forced close failure");
  if (armed && at === phase) exit();
};
if (phase.startsWith("close-")) {
  if (phase === "close-main") {
    await assert.rejects(TestSender.open(pair, remote), (error: unknown) => {
      assert(error instanceof AggregateError);
      assert.match(error.errors[0].message, /handoff failure/);
      assert.match(error.errors[1].message, /forced close/);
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
  armed = true;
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
  sender.append(Buffer.of(2));
  await sender.saved();
  throw new Error("The requested interruption was missed.");
}
