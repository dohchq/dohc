import { crashFacts, codeRoots } from "../crashReports/desktopCrashFacts";
import { join } from "node:path";
import { stateDir } from "../workspaces/WorkspaceRegistry";
import { createCodeFrames } from "../crashReports/crashReport";
import { createCrashReportStore } from "../crashReports/crashReportStore";

/**
 * Keeps a main module that failed to load in the crash report on this
 * computer, in the same file main's store reads. The entry loads this only
 * after the failure, so a healthy launch pays nothing for it. It never sends:
 * the next dohc that starts shows the report in Notices, and it leaves only
 * when the person clicks Send report.
 */
export function recordMainLoadFailure(error: unknown): void {
  createCrashReportStore({
    path: join(stateDir(), "crash-report.json"),
    endpoint: null,
    facts: crashFacts,
    codeFrame: createCodeFrames(codeRoots, process.platform),
    onChanged: () => undefined,
  }).record({ kind: "main-exception", error, origin: "module-load" });
}
