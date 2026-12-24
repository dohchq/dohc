import { describe, expect, it } from "vitest";
import { BoundedSendQueue } from "./boundedSendQueue";

describe("bounded transport send queue", () => {
  function fixture(maxBytes = 100) {
    const sent: { bytes: Buffer; binary: boolean; callback: (error?: Error) => void }[] = [];
    let drains = 0,
      errors = 0;
    const queue = new BoundedSendQueue({
      maxBytes,
      maxSegmentBytes: 8,
      send(bytes, binary, callback) {
        sent.push({ bytes, binary, callback });
      },
      onDrain() {
        drains++;
      },
      onError() {
        errors++;
      },
    });
    return { queue, sent, drains: () => drains, errors: () => errors };
  }
  it("segments byte streams without changing order and drains only after callbacks", () => {
    const run = fixture();
    const source = Buffer.from("0123456789abcdefghi");
    run.queue.write(source, true);
    source.fill(0);
    expect(run.sent).toHaveLength(1);
    run.sent[0]!.callback();
    expect(run.sent).toHaveLength(2);
    run.sent[1]!.callback();
    expect(run.sent).toHaveLength(3);
    expect(run.drains()).toBe(0);
    run.sent[2]!.callback();
    expect(Buffer.concat(run.sent.map((item) => item.bytes)).toString()).toBe(
      "0123456789abcdefghi",
    );
    expect(run.drains()).toBe(1);
  });
  it("counts the stalled active send and refuses queued overflow", () => {
    const run = fixture(48);
    run.queue.write(Buffer.alloc(8), true);
    run.queue.write(Buffer.alloc(8), true);
    run.queue.write(Buffer.alloc(1), true);
    expect(run.errors()).toBe(1);
    run.sent[0]!.callback();
    expect(run.sent).toHaveLength(1);
    expect(run.drains()).toBe(0);
  });
});
