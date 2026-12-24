import * as encoding from "lib0/encoding";
import { beforeEach, describe, expect, it, vi } from "vitest";

const yjsProbe = vi.hoisted(() => ({
  documentConstructions: 0,
  readUpdateV2Calls: 0,
  encodeStateAsUpdateCalls: 0,
}));

vi.mock("yjs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("yjs")>();
  class ProbedDoc extends actual.Doc {
    constructor(options?: ConstructorParameters<typeof actual.Doc>[0]) {
      super(options);
      yjsProbe.documentConstructions += 1;
    }
  }
  return {
    ...actual,
    Doc: ProbedDoc,
    readUpdateV2: (...args: Parameters<typeof actual.readUpdateV2>) => {
      yjsProbe.readUpdateV2Calls += 1;
      return actual.readUpdateV2(...args);
    },
    encodeStateAsUpdate: (...args: Parameters<typeof actual.encodeStateAsUpdate>) => {
      yjsProbe.encodeStateAsUpdateCalls += 1;
      return actual.encodeStateAsUpdate(...args);
    },
  };
});

import * as Y from "yjs";
import {
  validateOrderedLiveUpdateCut,
  type OrderedLiveUpdateCutFailureStage,
  type OrderedLiveUpdateCutFinalizeResult,
  type OrderedLiveUpdateCutPolicy,
  type OrderedLiveUpdateCutRefusal,
  type OrderedLiveUpdateCutResult,
} from "./orderedLiveUpdateCut.js";

const UNBOUNDED_FIXTURE_POLICY: OrderedLiveUpdateCutPolicy = {
  maxStructVisits: Number.MAX_SAFE_INTEGER,
  maxValueNodeVisits: Number.MAX_SAFE_INTEGER,
  maxDecodedPayloadByteVisits: Number.MAX_SAFE_INTEGER,
  maxStructClientGroupVisits: Number.MAX_SAFE_INTEGER,
  maxDeleteClientGroupVisits: Number.MAX_SAFE_INTEGER,
  maxDeleteIntervalVisits: Number.MAX_SAFE_INTEGER,
  maxIndexOperations: Number.MAX_SAFE_INTEGER,
};

beforeEach(() => resetProbe());

function resetProbe(): void {
  yjsProbe.documentConstructions = 0;
  yjsProbe.readUpdateV2Calls = 0;
  yjsProbe.encodeStateAsUpdateCalls = 0;
}

function accepted(result: OrderedLiveUpdateCutResult) {
  expect(
    result.kind === "refused" ? `${result.reason}:${stageName(result.stage)}` : result.kind,
  ).toBe("accepted");
  if (result.kind !== "accepted") throw new Error(`${result.reason}:${stageName(result.stage)}`);
  return result.cut;
}

function refused(
  result: OrderedLiveUpdateCutResult | OrderedLiveUpdateCutFinalizeResult,
  reason?: OrderedLiveUpdateCutRefusal["reason"],
  stage?: OrderedLiveUpdateCutFailureStage,
): OrderedLiveUpdateCutRefusal {
  expect(result.kind).toBe("refused");
  if (result.kind !== "refused") throw new Error("accepted unexpectedly");
  if (reason !== undefined) expect(result.reason).toBe(reason);
  if (stage !== undefined) expect(result.stage).toEqual(stage);
  return result;
}

function stageName(stage: OrderedLiveUpdateCutFailureStage): string {
  if (stage.kind !== "input") return stage.kind;
  return stage.role === "suffix" ? `${stage.role}:${stage.index}` : stage.role;
}

function highPolicy(
  overrides: Partial<OrderedLiveUpdateCutPolicy> = {},
): OrderedLiveUpdateCutPolicy {
  return { ...UNBOUNDED_FIXTURE_POLICY, ...overrides };
}

function updateWithText(text: string): Uint8Array {
  const source = new Y.Doc({ gc: false });
  const xmlText = new Y.XmlText();
  xmlText.insert(0, text);
  source.getXmlFragment("body").insert(0, [xmlText]);
  return Y.encodeStateAsUpdate(source);
}

function journalWithTwoDeltas(): {
  checkpoint: Uint8Array;
  suffix: Uint8Array;
  candidate: Uint8Array;
} {
  const complete = new Y.Doc({ gc: false });
  const body = complete.getXmlFragment("body");
  const text = new Y.XmlText();
  text.insert(0, "a");
  body.insert(0, [text]);
  const checkpoint = Y.encodeStateAsUpdate(complete);
  const checkpointVector = Y.encodeStateVector(complete);
  text.insert(1, "b");
  const suffix = Y.encodeStateAsUpdate(complete, checkpointVector);
  const suffixVector = Y.encodeStateVector(complete);
  text.insert(2, "c");
  const candidate = Y.encodeStateAsUpdate(complete, suffixVector);
  return { checkpoint, suffix, candidate };
}

function makeStructUpdate(
  clientId: number,
  startClock: number,
  structs: readonly (Y.Item | Y.GC | Y.Skip)[],
  deletes: readonly { clientId: number; startClock: number; length: number }[] = [],
): Uint8Array {
  const encoder = new Y.UpdateEncoderV1();
  encoding.writeVarUint(encoder.restEncoder, structs.length === 0 ? 0 : 1);
  if (structs.length > 0) {
    encoding.writeVarUint(encoder.restEncoder, structs.length);
    encoder.writeClient(clientId);
    encoding.writeVarUint(encoder.restEncoder, startClock);
    for (const struct of structs) struct.write(encoder, 0);
  }
  const byClient = new Map<number, typeof deletes>();
  for (const entry of deletes) {
    const current = byClient.get(entry.clientId) ?? [];
    byClient.set(entry.clientId, [...current, entry]);
  }
  encoding.writeVarUint(encoder.restEncoder, byClient.size);
  for (const [deleteClient, entries] of byClient) {
    encoder.resetDsCurVal();
    encoding.writeVarUint(encoder.restEncoder, deleteClient);
    encoding.writeVarUint(encoder.restEncoder, entries.length);
    for (const entry of entries) {
      encoder.writeDsClock(entry.startClock);
      encoder.writeDsLen(entry.length);
    }
  }
  return encoder.toUint8Array();
}

function gcUpdate(clientId: number, startClock: number, length: number): Uint8Array {
  return makeStructUpdate(clientId, startClock, [
    new Y.GC(Y.createID(clientId, startClock), length),
  ]);
}

function skipUpdate(clientId: number, startClock: number, length: number): Uint8Array {
  return makeStructUpdate(clientId, startClock, [
    new Y.Skip(Y.createID(clientId, startClock), length),
  ]);
}

function withTrailingByte(update: Uint8Array): Uint8Array {
  const trailing = new Uint8Array(update.byteLength + 1);
  trailing.set(update);
  trailing[trailing.byteLength - 1] = 0;
  return trailing;
}

function repeatedStructClientUpdate(clientId: number): Uint8Array {
  const encoder = new Y.UpdateEncoderV1();
  encoding.writeVarUint(encoder.restEncoder, 2);
  for (const clock of [0, 1]) {
    encoding.writeVarUint(encoder.restEncoder, 1);
    encoder.writeClient(clientId);
    encoding.writeVarUint(encoder.restEncoder, clock);
    new Y.GC(Y.createID(clientId, clock), 1).write(encoder, 0);
  }
  encoding.writeVarUint(encoder.restEncoder, 0);
  return encoder.toUint8Array();
}

function repeatedDeleteClientUpdate(clientId: number): Uint8Array {
  const encoder = new Y.UpdateEncoderV1();
  encoding.writeVarUint(encoder.restEncoder, 0);
  encoding.writeVarUint(encoder.restEncoder, 2);
  for (const clock of [0, 1]) {
    encoder.resetDsCurVal();
    encoding.writeVarUint(encoder.restEncoder, clientId);
    encoding.writeVarUint(encoder.restEncoder, 1);
    encoder.writeDsClock(clock);
    encoder.writeDsLen(1);
  }
  return encoder.toUint8Array();
}

function replacementItemUpdate(
  originalUpdate: Uint8Array,
  content: ConstructorParameters<typeof Y.Item>[7],
): Uint8Array {
  const original = firstItem(originalUpdate);
  return replacementItemFrom(original, content);
}

function firstItem(originalUpdate: Uint8Array): Y.Item {
  const original = Y.decodeUpdate(originalUpdate).structs.find(
    (struct): struct is Y.Item => struct instanceof Y.Item,
  );
  if (original === undefined) throw new Error("fixture lacks an Item");
  return original;
}

function replacementItemFrom(
  original: Y.Item,
  content: ConstructorParameters<typeof Y.Item>[7] = original.content,
  overrides: Partial<{
    origin: Y.ID | null;
    rightOrigin: Y.ID | null;
    parent: ConstructorParameters<typeof Y.Item>[5];
    parentSub: string | null;
  }> = {},
): Uint8Array {
  return makeStructUpdate(original.id.client, original.id.clock, [
    new Y.Item(
      Y.createID(original.id.client, original.id.clock),
      null,
      overrides.origin === undefined ? original.origin : overrides.origin,
      null,
      overrides.rightOrigin === undefined ? original.rightOrigin : overrides.rightOrigin,
      overrides.parent === undefined ? original.parent : overrides.parent,
      overrides.parentSub === undefined ? original.parentSub : overrides.parentSub,
      content,
    ),
  ]);
}

function firstStringItem(update: Uint8Array): Y.Item & { content: Y.ContentString } {
  const item = Y.decodeUpdate(update).structs.find(
    (struct): struct is Y.Item & { content: Y.ContentString } =>
      struct instanceof Y.Item && struct.content instanceof Y.ContentString,
  );
  if (item === undefined) throw new Error("fixture lacks ContentString");
  return item;
}

function slicedStringResend(
  original: Y.Item & { content: Y.ContentString },
  offset: number,
  overrides: Partial<{
    origin: Y.ID | null;
    rightOrigin: Y.ID | null;
    parent: ConstructorParameters<typeof Y.Item>[5];
    parentSub: string | null;
  }> = {},
): Uint8Array {
  const clock = original.id.clock + offset;
  return makeStructUpdate(original.id.client, clock, [
    new Y.Item(
      Y.createID(original.id.client, clock),
      null,
      overrides.origin === undefined ? Y.createID(original.id.client, clock - 1) : overrides.origin,
      null,
      overrides.rightOrigin === undefined ? original.rightOrigin : overrides.rightOrigin,
      overrides.parent === undefined ? null : overrides.parent,
      overrides.parentSub === undefined ? null : overrides.parentSub,
      new Y.ContentString(original.content.str.slice(offset)),
    ),
  ]);
}

function exactDeletedBinaryUpdate(targetBytes: number): Uint8Array {
  let payloadLength = targetBytes - 128;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const document = new Y.Doc({ gc: false });
    document.getXmlFragment("body");
    document.getMap("meta");
    const map = document.getMap<unknown>("frontmatter");
    map.set("discarded", new Uint8Array(payloadLength));
    map.delete("discarded");
    const update = Y.encodeStateAsUpdate(document);
    if (update.byteLength === targetBytes) return update;
    payloadLength += targetBytes - update.byteLength;
  }
  throw new Error(`could not produce ${targetBytes} update bytes`);
}

describe("validateOrderedLiveUpdateCut", () => {
  it("refuses reversed dependencies instead of relying on Yjs pending integration", () => {
    const updates = journalWithTwoDeltas();
    resetProbe();
    const rejection = refused(
      validateOrderedLiveUpdateCut(
        {
          mode: "journal-candidate",
          checkpoint: updates.suffix,
          suffix: [],
          candidate: updates.checkpoint,
        },
        highPolicy(),
      ),
      "invalid-update",
      { kind: "input", role: "checkpoint" },
    );
    expect(rejection.usage.decoderPasses).toBe(1);
    expect(yjsProbe.documentConstructions).toBe(0);
    expect(yjsProbe.readUpdateV2Calls).toBe(0);
  });

  it("rejects malformed/truncated/trailing updates at the causal input stage", () => {
    const checkpoint = updateWithText("checkpoint");
    for (const malformed of [
      new Uint8Array([1]),
      checkpoint.slice(0, -1),
      withTrailingByte(checkpoint),
    ]) {
      refused(
        validateOrderedLiveUpdateCut({ mode: "registration", checkpoint: malformed }, highPolicy()),
        "invalid-update",
        { kind: "input", role: "checkpoint" },
      );
    }
    refused(
      validateOrderedLiveUpdateCut(
        {
          mode: "journal-candidate",
          checkpoint,
          suffix: [withTrailingByte(checkpoint)],
          candidate: checkpoint,
        },
        highPolicy(),
      ),
      "invalid-update",
      { kind: "input", role: "suffix", index: 0 },
    );
  });

  it("rejects repeated client sections, zero ranges, and ContentJSON strictly", () => {
    refused(
      validateOrderedLiveUpdateCut(
        { mode: "registration", checkpoint: repeatedStructClientUpdate(5_001) },
        highPolicy(),
      ),
      "invalid-update",
      { kind: "input", role: "checkpoint" },
    );
    refused(
      validateOrderedLiveUpdateCut(
        { mode: "registration", checkpoint: repeatedDeleteClientUpdate(5_002) },
        highPolicy(),
      ),
      "invalid-update",
      { kind: "input", role: "checkpoint" },
    );
    refused(
      validateOrderedLiveUpdateCut(
        { mode: "registration", checkpoint: gcUpdate(5_003, 0, 0) },
        highPolicy(),
      ),
      "invalid-update",
      { kind: "input", role: "checkpoint" },
    );

    const ordinary = updateWithText("json");
    refused(
      validateOrderedLiveUpdateCut(
        {
          mode: "registration",
          checkpoint: replacementItemUpdate(ordinary, new Y.ContentJSON([{ allowed: true }])),
        },
        highPolicy(),
      ),
      "invalid-schema",
      { kind: "input", role: "checkpoint" },
    );
  });

  it("charges exact struct, value, client-group, and delete-interval visits cumulatively", () => {
    const clientId = 6_101;
    const checkpoint = makeStructUpdate(
      clientId,
      0,
      [new Y.GC(Y.createID(clientId, 0), 1)],
      [{ clientId, startClock: 0, length: 1 }],
    );
    const cut = accepted(
      validateOrderedLiveUpdateCut({ mode: "registration", checkpoint }, highPolicy()),
    );
    expect(cut.usage).toMatchObject({
      decoderPasses: 3,
      structVisits: 3,
      structClientGroupVisits: 3,
      deleteClientGroupVisits: 3,
      deleteIntervalVisits: 3,
    });
    for (const field of [
      "maxStructVisits",
      "maxStructClientGroupVisits",
      "maxDeleteClientGroupVisits",
      "maxDeleteIntervalVisits",
    ] as const) {
      expect(
        validateOrderedLiveUpdateCut(
          { mode: "registration", checkpoint },
          highPolicy({ [field]: 3 }),
        ).kind,
      ).toBe("accepted");
      refused(
        validateOrderedLiveUpdateCut(
          { mode: "registration", checkpoint },
          highPolicy({ [field]: 2 }),
        ),
        "capacity-refused",
        { kind: "final" },
      );
      resetProbe();
      refused(
        validateOrderedLiveUpdateCut(
          { mode: "registration", checkpoint },
          highPolicy({ [field]: 1 }),
        ),
        "capacity-refused",
        { kind: "input", role: "checkpoint" },
      );
      expect(yjsProbe.documentConstructions).toBe(0);
      expect(yjsProbe.readUpdateV2Calls).toBe(0);
    }

    const ordinary = updateWithText("value");
    const anyUpdate = replacementItemUpdate(ordinary, new Y.ContentAny([1]));
    const anyCut = accepted(
      validateOrderedLiveUpdateCut({ mode: "registration", checkpoint: anyUpdate }, highPolicy()),
    );
    expect(anyCut.usage.valueNodeVisits).toBe(3);
    expect(
      validateOrderedLiveUpdateCut(
        { mode: "registration", checkpoint: anyUpdate },
        highPolicy({ maxValueNodeVisits: 3 }),
      ).kind,
    ).toBe("accepted");
    refused(
      validateOrderedLiveUpdateCut(
        { mode: "registration", checkpoint: anyUpdate },
        highPolicy({ maxValueNodeVisits: 2 }),
      ),
      "capacity-refused",
      { kind: "final" },
    );
  });

  it("accepts exact resends, covered Skip, and huge GC without per-clock expansion", () => {
    const checkpoint = updateWithText("resend");
    const first = Y.decodeUpdate(checkpoint).structs[0];
    expect(first).toBeDefined();
    if (first === undefined) return;
    const coveredSkip = skipUpdate(first.id.client, first.id.clock, 1);
    const hugeGc = gcUpdate(8_881, 0, 0x7fff_ffff);
    expect(
      validateOrderedLiveUpdateCut(
        {
          mode: "journal-candidate",
          checkpoint,
          suffix: [checkpoint, coveredSkip],
          candidate: hugeGc,
        },
        highPolicy(),
      ).kind,
    ).toBe("accepted");
    refused(
      validateOrderedLiveUpdateCut(
        { mode: "registration", checkpoint: skipUpdate(9_991, 0, 1) },
        highPolicy(),
      ),
      "invalid-update",
      { kind: "input", role: "checkpoint" },
    );
    refused(
      validateOrderedLiveUpdateCut(
        {
          mode: "journal-candidate",
          checkpoint,
          suffix: [],
          candidate: makeStructUpdate(7, 0, [], [{ clientId: 99_991, startClock: 0, length: 1 }]),
        },
        highPolicy(),
      ),
      "invalid-update",
      { kind: "input", role: "candidate" },
    );
  });

  it("refuses a replay conflict that ordinary Yjs integration would discard", () => {
    const checkpoint = updateWithText("same");
    const first = Y.decodeUpdate(checkpoint).structs.find(
      (struct): struct is Y.Item => struct instanceof Y.Item,
    );
    expect(first).toBeDefined();
    if (first === undefined) return;
    const conflict = new Y.Item(
      Y.createID(first.id.client, first.id.clock),
      null,
      first.origin,
      null,
      first.rightOrigin,
      first.parent,
      first.parentSub,
      new Y.ContentString("different"),
    );
    refused(
      validateOrderedLiveUpdateCut(
        {
          mode: "journal-candidate",
          checkpoint,
          suffix: [],
          candidate: makeStructUpdate(first.id.client, first.id.clock, [conflict]),
        },
        highPolicy(),
      ),
      "invalid-update",
      { kind: "input", role: "candidate" },
    );
  });

  it("accepts semantic depth 128 and refuses depth 129 for Any binary and JSON strings", () => {
    const nested = (leaf: unknown, depth: number): unknown => {
      let value = leaf;
      for (let level = 0; level < depth; level += 1) value = [value];
      return value;
    };
    const original = firstItem(updateWithText("depth-boundary"));
    const anyAt128 = replacementItemFrom(
      original,
      new Y.ContentAny([nested(new Uint8Array([1, 2, 3]), 128)]),
    );
    expect(
      validateOrderedLiveUpdateCut({ mode: "registration", checkpoint: anyAt128 }, highPolicy())
        .kind,
    ).toBe("accepted");
    const anyAt129 = replacementItemFrom(
      original,
      new Y.ContentAny([nested(new Uint8Array([1, 2, 3]), 129)]),
    );
    refused(
      validateOrderedLiveUpdateCut({ mode: "registration", checkpoint: anyAt129 }, highPolicy()),
      "capacity-refused",
      { kind: "input", role: "checkpoint" },
    );

    const jsonAt128 = replacementItemFrom(
      original,
      new Y.ContentEmbed(nested("leaf", 128) as object),
    );
    expect(
      validateOrderedLiveUpdateCut({ mode: "registration", checkpoint: jsonAt128 }, highPolicy())
        .kind,
    ).toBe("accepted");
    const jsonAt129 = replacementItemFrom(
      original,
      new Y.ContentEmbed(nested("leaf", 129) as object),
    );
    refused(
      validateOrderedLiveUpdateCut({ mode: "registration", checkpoint: jsonAt129 }, highPolicy()),
      "capacity-refused",
      { kind: "input", role: "checkpoint" },
    );
  });

  it("pins parent, origins, parentSub, and continuation placement parity", () => {
    const checkpoint = updateWithText("placement");
    const first = firstItem(checkpoint);
    const conflicts = [
      replacementItemFrom(first, first.content, {
        parent: "frontmatter" as unknown as ConstructorParameters<typeof Y.Item>[5],
      }),
      replacementItemFrom(first, first.content, { origin: Y.createID(90_001, 0) }),
      replacementItemFrom(first, first.content, { rightOrigin: Y.createID(90_002, 0) }),
      replacementItemFrom(first, first.content, { parentSub: "other" }),
    ];
    for (const candidate of conflicts) {
      refused(
        validateOrderedLiveUpdateCut(
          {
            mode: "journal-candidate",
            checkpoint,
            suffix: [],
            candidate,
          },
          highPolicy(),
        ),
        "invalid-update",
        { kind: "input", role: "candidate" },
      );
    }

    const textItem = firstStringItem(checkpoint);
    expect(
      validateOrderedLiveUpdateCut(
        {
          mode: "journal-candidate",
          checkpoint,
          suffix: [],
          candidate: slicedStringResend(textItem, 1),
        },
        highPolicy(),
      ).kind,
    ).toBe("accepted");
    refused(
      validateOrderedLiveUpdateCut(
        {
          mode: "journal-candidate",
          checkpoint,
          suffix: [],
          candidate: slicedStringResend(textItem, 1, { origin: null, parent: textItem.parent }),
        },
        highPolicy(),
      ),
      "invalid-update",
      { kind: "input", role: "candidate" },
    );
  });

  it("guards astral interiors, raw delete endpoints, and retires deleted unsafe points", () => {
    const checkpoint = updateWithText("💩");
    const stringItem = firstStringItem(checkpoint);
    const clientId = stringItem.id.client;
    const startClock = stringItem.id.clock;
    const interiorSkip = skipUpdate(clientId, startClock + 1, 1);
    refused(
      validateOrderedLiveUpdateCut(
        {
          mode: "journal-candidate",
          checkpoint,
          suffix: [],
          candidate: interiorSkip,
        },
        highPolicy(),
      ),
      "invalid-update",
      { kind: "input", role: "candidate" },
    );

    for (const deletion of [
      { clientId, startClock, length: 1 },
      { clientId, startClock: startClock + 1, length: 1 },
    ]) {
      refused(
        validateOrderedLiveUpdateCut(
          {
            mode: "journal-candidate",
            checkpoint,
            suffix: [],
            candidate: makeStructUpdate(1, 0, [], [deletion]),
          },
          highPolicy(),
        ),
        "invalid-update",
        { kind: "input", role: "candidate" },
      );
    }

    const fullDelete = makeStructUpdate(
      1,
      0,
      [],
      [
        {
          clientId,
          startClock,
          length: 2,
        },
      ],
    );
    expect(
      validateOrderedLiveUpdateCut(
        {
          mode: "journal-candidate",
          checkpoint,
          suffix: [fullDelete],
          candidate: interiorSkip,
        },
        highPolicy(),
      ).kind,
    ).toBe("accepted");
  });

  it("requires complete delete coverage for ContentDeleted and GC and prevents resurrection", () => {
    const checkpoint = updateWithText("abc");
    const original = firstStringItem(checkpoint);
    const clientId = original.id.client;
    const startClock = original.id.clock;
    const deletedItem = new Y.Item(
      Y.createID(clientId, startClock),
      null,
      original.origin,
      null,
      original.rightOrigin,
      original.parent,
      original.parentSub,
      new Y.ContentDeleted(3),
    );
    const deletedWithoutCoverage = makeStructUpdate(clientId, startClock, [deletedItem]);
    const deletedPartial = makeStructUpdate(
      clientId,
      startClock,
      [deletedItem],
      [
        {
          clientId,
          startClock,
          length: 2,
        },
      ],
    );
    const deletedComplete = makeStructUpdate(
      clientId,
      startClock,
      [deletedItem],
      [
        {
          clientId,
          startClock,
          length: 3,
        },
      ],
    );
    for (const candidate of [deletedWithoutCoverage, deletedPartial]) {
      refused(
        validateOrderedLiveUpdateCut(
          {
            mode: "journal-candidate",
            checkpoint,
            suffix: [],
            candidate,
          },
          highPolicy(),
        ),
        "invalid-update",
        { kind: "input", role: "candidate" },
      );
    }
    const noResurrection = accepted(
      validateOrderedLiveUpdateCut(
        {
          mode: "journal-candidate",
          checkpoint,
          suffix: [deletedComplete, replacementItemFrom(original)],
          candidate: makeStructUpdate(clientId, startClock, [
            new Y.GC(Y.createID(clientId, startClock), 3),
          ]),
        },
        highPolicy(),
      ),
    );
    expect(noResurrection.document.getXmlFragment("body").toString()).toBe("");

    const gc = new Y.GC(Y.createID(clientId, startClock), 3);
    const gcPartial = makeStructUpdate(
      clientId,
      startClock,
      [gc],
      [
        {
          clientId,
          startClock,
          length: 2,
        },
      ],
    );
    const gcComplete = makeStructUpdate(
      clientId,
      startClock,
      [gc],
      [
        {
          clientId,
          startClock,
          length: 3,
        },
      ],
    );
    refused(
      validateOrderedLiveUpdateCut(
        {
          mode: "journal-candidate",
          checkpoint,
          suffix: [],
          candidate: gcPartial,
        },
        highPolicy(),
      ),
      "invalid-update",
      { kind: "input", role: "candidate" },
    );
    expect(
      validateOrderedLiveUpdateCut(
        {
          mode: "journal-candidate",
          checkpoint,
          suffix: [],
          candidate: gcComplete,
        },
        highPolicy(),
      ).kind,
    ).toBe("accepted");
  });
});

describe("[held-boundary] ordered cut portable limits", () => {
  it("pins exact and one-over 20 MiB entry/state boundaries", () => {
    const exact = exactDeletedBinaryUpdate(20 * 1024 * 1024);
    expect(
      validateOrderedLiveUpdateCut({ mode: "registration", checkpoint: exact }, highPolicy()).kind,
    ).toBe("accepted");

    const over = new Uint8Array(exact.byteLength + 1);
    over.set(exact);
    refused(
      validateOrderedLiveUpdateCut({ mode: "registration", checkpoint: over }, highPolicy()),
      "capacity-refused",
      { kind: "input", role: "checkpoint" },
    );

    const almost = exactDeletedBinaryUpdate(20 * 1024 * 1024 - 1);
    const empty = Y.encodeStateAsUpdate(new Y.Doc({ gc: false }));
    expect(
      validateOrderedLiveUpdateCut(
        {
          mode: "journal-candidate",
          checkpoint: empty,
          suffix: [almost],
          candidate: empty,
        },
        highPolicy(),
      ).kind,
    ).toBe("accepted");
    refused(
      validateOrderedLiveUpdateCut(
        {
          mode: "journal-candidate",
          checkpoint: empty,
          suffix: [exact],
          candidate: empty,
        },
        highPolicy(),
      ),
      "capacity-refused",
      { kind: "input", role: "suffix", index: 0 },
    );

    resetProbe();
    const overState = refused(
      validateOrderedLiveUpdateCut(
        {
          mode: "journal-candidate",
          checkpoint: exact,
          suffix: [],
          candidate: gcUpdate(91_001, 0, 1),
        },
        highPolicy(),
      ),
      "capacity-refused",
      { kind: "final" },
    );
    expect(overState.usage.measuredStateByteVisits).toBeGreaterThan(20 * 1024 * 1024);
    expect(yjsProbe.encodeStateAsUpdateCalls).toBe(0);
  });
});
