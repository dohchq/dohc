import { closeSync, openSync, writeFileSync, rmSync, linkSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { addChecksum } from "../../secondCopyCommits";
import { RelayFingerprint } from "../../secondCopyFingerprint";
import { fixture, MemoryHistory } from "./fixture";
import { TestSender } from "./sender";
import { transition } from "./wal";

function repeatedPages() {
  const header = Buffer.alloc(32);
  header.writeUInt32BE(0x377f0682);
  header.writeUInt32BE(3007000, 4);
  header.writeUInt32BE(512, 8);
  let sum = addChecksum([0, 0], header.subarray(0, 24));
  header.writeUInt32BE(sum[0], 24);
  header.writeUInt32BE(sum[1], 28);
  function frame(page: number, data: number, size = 0) {
    const bytes = Buffer.alloc(24 + 512);
    bytes.writeUInt32BE(page);
    bytes.writeUInt32BE(size, 4);
    bytes.fill(data, 24);
    sum = addChecksum(addChecksum(sum, bytes.subarray(0, 8)), bytes.subarray(24));
    bytes.writeUInt32BE(sum[0], 16);
    bytes.writeUInt32BE(sum[1], 20);
    return bytes;
  }
  return Buffer.concat([header, frame(2, 4), frame(3, 5), frame(2, 6, 2)]);
}

it("uses the last frame and discards truncated pages with and without the page map", () => {
  const { pair, root } = fixture(512);
  try {
    const path = join(root, "frames");
    const read = (bytes: Buffer, limit: number) => {
      const fp = new RelayFingerprint(pair.key, 512, 3);
      fp.read(1, Buffer.alloc(1536, 1));
      writeFileSync(path, bytes);
      const fd = openSync(path, "r");
      try {
        return { ...transition(fd, fp, 512, limit), value: fp.value };
      } finally {
        closeSync(fd);
      }
    };
    const frames = repeatedPages();
    const expected = new RelayFingerprint(pair.key, 512, 2);
    expected.read(1, Buffer.concat([Buffer.alloc(512, 1), Buffer.alloc(512, 6)]));
    const held = read(frames, 1024);
    expect(held.commit!.pages.get(2)).toEqual(Buffer.alloc(512, 6));
    expect(held.value).toBe(expected.value);
    expect(read(frames, 512)).toEqual({ ...held, commit: null });
    expect(() => read(frames.subarray(0, -1), 512)).toThrow(/WAL length/);
    frames[frames.length - 1] = 7;
    expect(() => read(frames, 512)).toThrow(/committed WAL/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("restores a 512-byte-page full and bounds the next insert before mutation", async () => {
  const { pair, root } = fixture(512);
  const remote = new MemoryHistory(pair);
  try {
    const sender = await TestSender.open(pair, remote, { addition: 4096 });
    const data = Buffer.alloc(65536, 3);
    try {
      sender.append(data);
      await sender.saved();
      const bound = sender.source.safetyBound(1);
      sender.append(Buffer.of(4));
      expect(sender.pressure.usage.bytes).toBeGreaterThan(0);
      expect(sender.pressure.usage.bytes).toBeLessThanOrEqual(bound);
      await sender.saved();
    } finally {
      await sender.close();
    }
    const copies = await remote.rebuild(root);
    expect(copies.map((c) => c.stamp)).toEqual([1, 3, 4]);
    expect(copies[1]!.values[0]!.equals(data)).toBe(true);
    expect(copies[2]!.values[1]).toEqual(Buffer.of(4));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 45000);

it.each(["main", "side"] as const)(
  "refuses a linked %s WAL before opening SQLite",
  async (name) => {
    const { pair, root } = fixture();
    try {
      const file = join(root, "unrelated");
      writeFileSync(file, Buffer.alloc(32));
      const wal = pair[name] + "-wal";
      linkSync(file, wal);
      await expect(TestSender.open(pair, new MemoryHistory(pair))).rejects.toThrow(/WAL path/);
      unlinkSync(wal);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
