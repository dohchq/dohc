import { appWords } from "@dohc/interface-words/apps";
import { useRouter } from "expo-router";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ServerError, shownProblem } from "../server/client";
import { ownerApps } from "../home/homeModel";
import type { PhoneApp } from "../server/phoneApps";
import { useFailureReport, useProblemText } from "../workspace/useView";
import type { AppRunner, AppScope, WorkspaceApps } from "./appStore";
import { canOpenApps } from "./canOpenApps";
import { opensFromHome } from "./reviewControls";

/**
 * Home's tap on an app: an approved one opens, one launch at a time, and any other opens its review. Leaving Home ends
 * a launch still on its way. A failed launch, or the app Home opened stopping, is a toast and a Notices row, one per
 * app. Try again acts on the app's current row: it opens the app while it is approved, its review otherwise. For the
 * owner's app the catalog lists another version of in its place, that is the row Home shows, and otherwise nothing. A
 * refused launch reads the apps again first.
 */
export function useOpenApp(apps: WorkspaceApps | null, runner: AppRunner) {
  const router = useRouter();
  const { report, clear } = useFailureReport();
  const problemText = useProblemText();
  const reported = useRef(new Set<string>());
  const idOf = (publicationId: string) => `open:${apps?.workspaceId}:${publicationId}`;
  const [leaving] = useState(() => new AbortController());
  useEffect(() => () => leaving.abort(), [leaving]);
  useEffect(
    () => () => {
      for (const id of reported.current) clear(id);
    },
    [clear],
  );
  const busy = useRef(false);
  const opened = useRef<{
    readonly app: AppScope | null;
    readonly source: PhoneApp;
    readonly name: string;
  } | null>(null);
  const review = (publicationId: string) =>
    router.push({ pathname: "/app-review", params: { id: publicationId } });
  const fail = (failed: PhoneApp, name: string, title: string, body?: string) => {
    const id = idOf(failed.publicationId);
    reported.current.add(id);
    report(id, title, body, () => {
      clear(id);
      const listed = apps?.state().apps ?? [];
      const now =
        listed.find((app) => app.publicationId === failed.publicationId) ??
        (failed.audience === "owner" ? ownerApps(listed, failed.appRoot)?.app : undefined);
      if (!now) return;
      if (opensFromHome(now, canOpenApps)) void latest.current.open(now, name);
      else review(now.publicationId);
    });
  };

  const open = async (app: PhoneApp, name: string) => {
    if (!opensFromHome(app, canOpenApps)) return review(app.publicationId);
    if (!apps || busy.current || leaving.signal.aborted || runner.launching()) return;
    busy.current = true;
    clear(idOf(app.publicationId));
    const here = () => !leaving.signal.aborted && apps.isLive();
    try {
      const opening = apps.open({ ...app, name }, leaving.signal);
      if (here()) router.push("/app-run");
      if (await opening) opened.current = { app: runner.state(), source: app, name };
    } catch (error) {
      const problem = shownProblem(error);
      if (!here() || problem === null) return;
      if (problem === "refused") await apps.refresh().catch(() => undefined);
      if (!here()) return;
      if (error instanceof ServerError && error.code === "conflict")
        fail(app, name, appWords.changed);
      else fail(app, name, appWords.openFailed, problemText(problem));
    } finally {
      busy.current = false;
    }
  };
  const latest = useRef({ open, review });
  latest.current = { open, review };
  const [actions] = useState(() => ({
    open: (app: PhoneApp, name: string) => latest.current.open(app, name),
    review: (publicationId: string) => latest.current.review(publicationId),
  }));

  const stopped = useSyncExternalStore(runner.subscribe, runner.stopped);
  useEffect(() => {
    const home = opened.current;
    if (!stopped || stopped !== home?.app) return;
    opened.current = null;
    if (!leaving.signal.aborted && apps?.isLive()) fail(home.source, home.name, appWords.stopped);
  }, [stopped]);

  return actions;
}
