import { DaemonRefusalError } from "../live/daemonLiveAdapter";
import type { VersionBlockedFiles, VersionUnwrittenFiles } from "./versionedWireContract";

/** Either files stopped the version change, or it happened and left files unwritten. */
export type VersionFilesOutcome =
  | { kind: "blocked"; files: readonly VersionBlockedFiles[] }
  | { kind: "unwritten"; files: readonly VersionUnwrittenFiles[] };

/**
 * A version change that files stopped, or that left files unwritten. It is
 * thrown, so no caller takes either for a finished change.
 */
export class VersionFilesError extends DaemonRefusalError {
  /** True when a new version was made before files stopped the switch to it. */
  versionMade = false;

  constructor(
    readonly outcome: VersionFilesOutcome,
    // The refusal that named one file, whose code and message this keeps.
    refusal?: DaemonRefusalError,
  ) {
    super(
      {
        code: refusal?.wireCode ?? "INTERNAL",
        message: refusal?.message ?? "file-write-incomplete",
        retry: refusal?.retry ?? "no",
      },
      refusal,
    );
  }
}
