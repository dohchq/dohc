import { expect, it, vi } from "vitest";
import * as Y from "yjs";
import { markdownToYDoc, yDocToMarkdown } from "@dohc/ydoc-projection";
import {
  admitBodySequenceNotes,
  WORKER_LIVE_VALIDATION_POLICY,
} from "@dohc/ydoc-projection/live-journal-validation";
import {
  cleanupLiveDeliveryFixtures,
  hash,
  registered,
} from "../../../packages/ydoc-projection/src/liveCommittedDeliveryTestSupport.js";
import { BODY_SEQUENCE_SETTING } from "./bodySequenceSetting.js";
import { createLiveValidationExecutor } from "./liveValidation.js";

const run = process.env.DOHC_LIVE_CHECKPOINT;
const full = run === "full";
const notes = full
  ? [
      {
        format: 2,
        paragraphs: 24_900,
        maxIndexOperations: WORKER_LIVE_VALIDATION_POLICY.maxIndexOperations,
      },
    ]
  : [
      { format: 2, paragraphs: 800, maxIndexOperations: 2_500_000 },
      { format: 1, paragraphs: 800, maxIndexOperations: 1_900_000 },
    ];

it.runIf(run === "reduced" || full).each(notes)(
  "accepts 400 live edits near the index limit in format $format",
  async ({ format, paragraphs, maxIndexOperations }) => {
    vi.stubEnv(BODY_SEQUENCE_SETTING, "1");
    admitBodySequenceNotes(true);
    const policy = {
      ...WORKER_LIVE_VALIDATION_POLICY,
      maxIndexOperations,
    };
    const note = markdownToYDoc(`${"a".repeat(201)}\n\n${"a\n\n".repeat(paragraphs)}`, {
      bodySequence: format === 2,
      clientID: 7,
    });
    const baseline = Y.encodeStateAsUpdate(note);
    note.destroy();
    const { storage, input, doc, actor, close } = registered({
      baselineBytes: baseline,
      deployment: true,
      registrationPolicy: policy,
      workspaceQuotaBytes: 200 * 1024 * 1024,
    });
    const pool = createLiveValidationExecutor(undefined, undefined, full ? 60_000 : undefined);
    const validate = pool.validator(policy);
    try {
      expect(doc.getMap("meta").get("schemaVersion")).toBe(format);
      doc.clientID = 8;
      const document = input.evidence.document;
      const current = storage.resolveCurrentLiveDocumentBinding({ document, actor });
      if (current.kind !== "current") throw new Error(JSON.stringify(current));
      const text =
        format === 2
          ? doc.getText("sequence")
          : ((doc.getXmlFragment("body").get(0) as Y.XmlElement).get(0) as Y.XmlText);
      const offset = format === 2 ? 1 : 0;
      for (let edit = 0; edit < 400; edit++) {
        let candidate: Uint8Array | undefined;
        doc.once("update", (bytes: Uint8Array) => (candidate = bytes));
        if (edit < 200) text.delete(offset, 1);
        else text.insert(offset, "b");
        if (!candidate) throw new Error(`Edit ${edit} did not produce an update.`);
        const read = storage.readLiveUpdateJournalCut({ document });
        if (read.kind !== "cut") throw new Error(JSON.stringify(read));
        const cut = read.cut;
        const validation = await validate({
          document,
          currentPath: cut.currentPath,
          checkpoint: cut.checkpoint.bytes,
          suffix: cut.suffix.map((row) => row.bytes),
          candidate,
        });
        if (validation.kind === "retry") throw new Error(`Edit ${edit} must be retried.`);
        const { result } = storage.commitLiveUpdateJournal({
          host: current.host,
          actor,
          expectedAuthority: current.authority,
          metadata: {
            deliveryId: `edit-${edit}`,
            updateDigest: hash(candidate),
            binding: current.binding,
          },
          cutToken: cut,
          validation,
          updateBytes: candidate,
          receivedAtMs: 30 + edit,
        });
        expect(result, `Edit ${edit + 1}`).toMatchObject({ kind: "accepted" });
        if (full && (edit + 1) % 25 === 0)
          process.stdout.write(`Accepted ${edit + 1} of 400 edits.\n`);
      }
      const read = storage.readLiveUpdateJournalCut({ document });
      if (read.kind !== "cut") throw new Error(JSON.stringify(read));
      const saved = new Y.Doc();
      try {
        Y.applyUpdate(saved, read.cut.checkpoint.bytes);
        for (const row of read.cut.suffix) Y.applyUpdate(saved, row.bytes);
        expect(yDocToMarkdown(saved)).toBe(yDocToMarkdown(doc));
      } finally {
        saved.destroy();
      }
    } finally {
      await pool.close();
      doc.destroy();
      close();
      cleanupLiveDeliveryFixtures();
      admitBodySequenceNotes(false);
      vi.unstubAllEnvs();
    }
  },
  full ? 60 * 60_000 : 180_000,
);
