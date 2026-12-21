import { createLiveMarkdownRegistrationValidator } from "@dohc/ydoc-projection/live-journal-validation";
import { NoteDoesNotFitError } from "@dohc/ydoc-projection";
import { buildRichdocSeed } from "@dohc/workspace-engine-client";
import {
  createLiveJournalReplays,
  createLiveMarkdownJournalValidator,
  type LiveMarkdownJournalTiming,
} from "@dohc/ydoc-projection/live-journal-validation";
import type { LiveValidationWork } from "./liveValidation.js";
import { liveJournalCheckpointDue } from "./storage/liveJournalCheckpoint.js";
import { validateOrdinaryActivation } from "./storage/ordinaryActivationValidation.js";
const send = process.send?.bind(process);
if (!send) throw new Error("Live validation requires a child process.");
// The replay of the last journal check this process accepted, which the next check of the same
// note begins from. It is let go before any other work, so it never takes memory beside it.
const replays = createLiveJournalReplays();
process.on("message", (message) => {
  const work = message as LiveValidationWork;
  if (work.kind !== "journal" || work.fresh) replays.clear();
  if (work.kind === "seed") {
    try {
      send({ kind: "seed", update: buildRichdocSeed(work.input.markdown, work.input.clients) });
    } catch (error) {
      send(
        error instanceof NoteDoesNotFitError
          ? { kind: "seed-does-not-fit" }
          : { kind: "failed", errorClass: error instanceof Error ? error.name : typeof error },
      );
    }
    return;
  }
  if (work.kind === "activation") {
    send(validateOrdinaryActivation(work.input, work.policy));
    return;
  }
  if (work.kind === "settlement") {
    const result = createLiveMarkdownRegistrationValidator(work.policy)(work.input);
    send(
      result.kind === "accepted"
        ? {
            kind: "accepted",
            evidence: {
              stateUpdateSha256: result.evidence.stateUpdateSha256,
              projectedMarkdownSha256: result.evidence.projectedMarkdownSha256,
              projectedMarkdownByteLength: result.evidence.projectedMarkdownByteLength,
            },
          }
        : result,
    );
    return;
  }
  const { policy, input } = work;
  const startedAt = performance.now();
  const steps: LiveMarkdownJournalTiming = {};
  const { retainStateUpdate, ...projectionInput } = input;
  const resumedBefore = replays.resumedCuts;
  let result: ReturnType<ReturnType<typeof createLiveMarkdownJournalValidator>>;
  try {
    result = createLiveMarkdownJournalValidator(
      policy,
      false,
      steps,
      work.fresh ? undefined : replays,
    )(projectionInput);
  } catch (error) {
    // A validator failure is no verdict on the edit: the relay tries it again and names the failure.
    send({ kind: "failed", errorClass: error instanceof Error ? error.name : typeof error });
    return;
  }
  if (
    result.kind === "accepted" &&
    !retainStateUpdate &&
    !liveJournalCheckpointDue(
      input.suffix.length + 1,
      input.suffix.reduce((bytes, update) => bytes + update.byteLength, input.candidate.byteLength),
    )
  ) {
    // Do not invoke the stateUpdate getter or clone its bytes before a checkpoint is due.
    const evidence: PropertyDescriptorMap = Object.getOwnPropertyDescriptors(result.evidence);
    delete evidence.stateUpdate;
    send({ kind: result.kind, evidence: Object.defineProperties({}, evidence), timing: timing() });
  } else {
    send({ ...result, timing: timing() });
  }
  // The parent takes these off the answer for its timing line; they are not part of the verdict.
  function timing() {
    return {
      ...steps,
      workerMs: performance.now() - startedAt,
      resumed: replays.resumedCuts > resumedBefore,
    };
  }
});
// The parent starts a check's time limit only once the child can read it.
send({ kind: "ready" });
