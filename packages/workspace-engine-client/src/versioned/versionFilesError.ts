import { DaemonRefusalError } from "../live/daemonLiveAdapter";
import type { VersionBlockedFiles, VersionUnwrittenFiles } from "./versionedWireContract";

/** Either files stopped the version change, or it happened and left files unwritten. */
export type VersionFilesOutcome =
  | { kind: "blocked"; files: readonly VersionBlockedFiles[] }
  | { kind: "unwritten"; files: readonly VersionUnwrittenFiles[] };

/**
 * A version change that files stopped, or that left files unwritten. Files that
 * stop a received change from being written throw it too. It is thrown, so no
 * caller takes either for a finished change.
 */
export class VersionFilesError extends DaemonRefusalError {
  constructor(
    readonly outcome: VersionFilesOutcome,
    // What named one file. This keeps an engine refusal's code and message.
    cause?: unknown,
  ) {
    const refusal = cause instanceof DaemonRefusalError ? cause : undefined;
    super(
      {
        code: refusal?.wireCode ?? "INTERNAL",
        message: refusal?.message ?? "file-write-incomplete",
        retry: refusal?.retry ?? "no",
      },
      cause,
    );
  }
}
