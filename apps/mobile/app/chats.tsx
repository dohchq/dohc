import { useMemo } from "react";
import { ChatsScreen, ServerChats } from "../src/chats/Chats";
import { useWorkspaces } from "../src/chats/Workspaces";
import { syncProblem } from "../src/demo";
import { NotYet } from "../src/NotYet";
import { SyncBand } from "../src/notices/SyncBand";

// The sample's sheets, which name its files and people, in a sample build only (src/sampleBuild.ts).
// src/routes.test.ts reads the next statement as text, on one line.
// oxfmt-ignore
const demo = __DEV__ || process.env.EXPO_PUBLIC_DOHC_SAMPLE === "1" ? (require("../src/chats/demoSheets") as typeof import("../src/chats/demoSheets")) : null;

// The sample's workspaces, on the screen a signed-in build shows.
function ChatsFromSample() {
  const { current } = useWorkspaces();
  demo?.useDemoSheet();
  const sections = useMemo(
    () => current && (demo?.demoSections(current.sections) ?? current.sections),
    [current],
  );
  return (
    <ChatsScreen
      key={current?.id}
      current={current}
      sections={sections}
      notice={
        <>
          {current ? null : <NotYet symbol="person.crop.circle.badge.plus" title="First run" />}
          {syncProblem ? <SyncBand problem={syncProblem} /> : null}
        </>
      }
    />
  );
}

export default demo ? ChatsFromSample : ServerChats;
