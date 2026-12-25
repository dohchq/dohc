import { afterEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { oldFormatNote } from "../../../packages/ydoc-projection/src/bodySequenceTestSupport.js";
import {
  cleanupLiveDeliveryFixtures,
  registered,
} from "../../../packages/ydoc-projection/src/liveCommittedDeliveryTestSupport.js";
import { openRelayDeployment } from "./relayDeployment.js";
import { cleanups, fixture, limits } from "./namedLiveRoutes.test-helper";

afterEach(async () => {
  const owned = cleanups.splice(0).reverse();
  vi.restoreAllMocks();
  for (const cleanup of owned) await cleanup();
  cleanupLiveDeliveryFixtures();
});

function formatOne(): Uint8Array {
  const doc = oldFormatNote();
  try {
    return Y.encodeStateAsUpdate(doc);
  } finally {
    doc.destroy();
  }
}

function restarted(baseline: Uint8Array) {
  const f = registered({ deployment: true, baselineBytes: baseline });
  const document = f.input.evidence.document;
  f.close();
  const { storage } = openRelayDeployment(f.configPath);
  return { storage, document };
}

it("refuses a format-1 note registered before a restart", () => {
  const { storage, document } = restarted(formatOne());
  try {
    expect(storage.liveNoteFormatOld(document)).toBe(true);
  } finally {
    storage.close();
  }
});

type Fixture = Awaited<ReturnType<typeof fixture>>;
type Client = [
  string,
  () => Promise<{ f: Fixture; connect: () => ReturnType<Fixture["connect"]> }>,
];

const clients: Client[] = [
  [
    "named share page",
    async () => {
      const f = await fixture(limits);
      const { token } = await f.mint();
      return { f, connect: () => f.connect(token) };
    },
  ],
];

const holdFormatOne = (f: Fixture) =>
  vi
    .spyOn(f.storage, "liveNoteFormatOld")
    .mockImplementation((document) => document.lineageClaimId === f.binding.lineageClaimId);

it.each(clients)(
  "closes the %s's socket on a format-1 note before its room's capture",
  async (_client, open) => {
    const { f, connect } = await open();
    const formatOld = holdFormatOne(f);
    const socket = connect();
    expect(await socket.closed).toEqual([1013, "note_format_old"]);
    expect(Math.max(0, ...f.captureNative.mock.invocationCallOrder)).toBeLessThan(
      formatOld.mock.invocationCallOrder[0]!,
    );
  },
);
