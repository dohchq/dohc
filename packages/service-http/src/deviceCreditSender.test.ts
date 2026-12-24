import { expect, it } from "vitest";
import { DeviceCreditSender } from "./deviceCreditSender";

it("stalls at the peer window and resumes only on new valid cumulative credit", () => {
  const sent: Buffer[] = [];
  let drains = 0,
    errors = 0;
  const queue = new DeviceCreditSender({
    maxQueuedBytes: 1024,
    maxPayloadBytes: 8,
    windowBytes: 48,
    send(bytes, done) {
      sent.push(Buffer.from(bytes));
      done();
    },
    onDrain() {
      drains++;
    },
    onError() {
      errors++;
    },
  });
  queue.write(Buffer.from("0123456789abcdefghijklmnopqrstuv"));
  expect(sent).toHaveLength(2);
  expect(drains).toBe(0);
  queue.acknowledge(24);
  expect(sent).toHaveLength(3);
  queue.acknowledge(48);
  expect(sent).toHaveLength(4);
  expect(drains).toBe(1);
  expect(Buffer.concat(sent).toString()).toBe("0123456789abcdefghijklmnopqrstuv");
  queue.acknowledge(48);
  expect(errors).toBe(1);
});
