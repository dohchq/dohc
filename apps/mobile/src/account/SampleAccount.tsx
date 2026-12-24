import { chatWords } from "@dohc/interface-words/notices";
import { useEffect, useState, type ReactNode } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { changingCanvasOps, sampleCanvasOps } from "../canvas/sample";
import {
  createSampleOutbox,
  createSampleWakes,
  createSampleWorkspace,
  sampleScope,
} from "../conversation/sample";
import { createDraftStore } from "../conversation/drafts";
import { createAnswerDrafts } from "../notices/answerDrafts";
import { createUnsentCaptures } from "../home/unsentCapture";
import { demoMode } from "../demo";
import { createAgentStates } from "../agents/agentState";
import { createSampleNoticeStore, createSampleQuestions } from "../notices/sample";
import type { PageDrafts } from "../pages/pageDrafts";
import { SharedText } from "../../modules/capture-shortcut";
import { createSharedText } from "../home/sharedText";
import { createScopedEnds } from "../pages/pageLive";
import { createSamplePeople, createSampleRelay, samplePageOps } from "../pages/sample";
import type { SignIn } from "../server/account";
import { createCaptureQueue } from "../server/captureQueue";
import { createKeptDatabase } from "../server/keptDatabase";
import type { Outbox } from "../server/outbox";
import { createSampleClient } from "../server/sample";
import { createKeptChanges } from "../collections/keptChanges";
import type { SketchDrafts } from "../sketches/sketchDrafts";
import { AccountContexts, type AccountStatus, type AccountStores } from "./AccountProvider";

// The sample build's account: signed in to no server, with one workspace open whose reads, wakes, outbox and Notices
// are the sample's, in memory (src/conversation/sample.ts, src/notices/sample.ts), and a server in memory for the reads
// Notices makes and the pages it opens (src/pages/sample.ts). The server's screens read it as they read a real account.

/** A part of the account the sample doesn't have: `fields` answer, and any other method throws, naming the part. */
const inert = <T extends object>(name: string, fields: Partial<T> = {}): T =>
  new Proxy(fields, {
    get: (target, key) =>
      Reflect.has(target, key)
        ? Reflect.get(target, key)
        : typeof key === "symbol" || key === "then"
          ? undefined
          : () => {
              throw new Error(`The sample has no ${name}: ${key} isn't available`);
            },
  }) as T;

const nothing = () => undefined;

const data = createSampleWorkspace(demoMode);
const people = demoMode === "page-people" ? createSamplePeople() : null;

const canvasOps = demoMode === "canvas-changes" ? changingCanvasOps(Date.now) : sampleCanvasOps;

const signIn: SignIn = {
  origin: sampleScope.origin,
  userId: sampleScope.accountId,
  email: "you@sample.dohc.invalid",
  client: createSampleClient(
    sampleScope.origin,
    (name, args) =>
      data.ops(name, args) ??
      people?.(name, args) ??
      samplePageOps(name, args) ??
      canvasOps(name, args),
    createSampleRelay(sampleScope.workspaceId, demoMode === "page-arrivals"),
  ),
  accountName: () => Promise.resolve(chatWords.you),
  isCurrent: () => true,
};

const status: AccountStatus = {
  state: { status: "signed-in", signIn },
  deletion: "none",
  workspaces: {
    status: "ready",
    workspaces: [
      {
        workspaceId: sampleScope.workspaceId,
        name: "Lisbon trip",
        canOpen: true,
        showOnPhone: true,
        photoCaptureAvailable: true,
      },
    ],
    problem: null,
    pending: new Set(),
  },
  currentWorkspaceId: sampleScope.workspaceId,
  choosingWorkspace: false,
};

const sampleStores = (
  sampleOutbox = createSampleOutbox(demoMode),
  notices = createSampleNoticeStore(demoMode),
  questions = createSampleQuestions(demoMode, sampleOutbox),
  wakes = createSampleWakes(demoMode),
): AccountStores => ({
  account: inert("account"),
  signIn,
  // A read never shows the sample outbox's messages, so there's nothing to hand off.
  outbox: inert<Outbox>("outbox", { ...sampleOutbox, handoff: nothing }),
  // The phone's own queue and kept.db, so the sample's UI tests keep and send a capture as a person's phone does.
  captureQueue: createCaptureQueue({ store: createKeptDatabase() }),
  sharedText: createSharedText(SharedText),
  keptShares: null,
  data,
  notices,
  questions,
  wakes,
  agents: createAgentStates({
    workspaceId: sampleScope.workspaceId,
    scope: sampleScope,
    wakes,
    questions,
    notices,
    outbox: sampleOutbox,
  }),
  runner: inert("app runner"),
  apps: null,
  collections: null,
  livePages: createScopedEnds(),
  alerts: null,
  workspaceList: null,
  cacheRows: inert("cache"),
  drafts: createDraftStore(),
  answerDrafts: createAnswerDrafts(null),
  tappedReplies: inert("replies typed in alerts"),
  unsentCaptures: createUnsentCaptures(),
  sketchDrafts: inert<SketchDrafts>("unsaved sketches", {
    read: () => Promise.resolve(null),
    write: nothing,
    current: (_signIn, _workspaceId, _objectId, kept) => kept,
    onServer: nothing,
  }),
  pageDrafts: inert<PageDrafts>("unsaved page edits", {
    open: () => ({
      take: () => Promise.resolve([]),
      keep: nothing,
      setAside: nothing,
      drop: nothing,
      discard: nothing,
      end: nothing,
    }),
    stranded: () => Promise.resolve([]),
  }),
  keptChanges: createKeptChanges({ store: null }),
  chooseWorkspace: nothing,
  preloadWorkspace: nothing,
  reloadWorkspaces: nothing,
  setShowOnPhone: nothing,
});

export function SampleAccount({ children }: { children: ReactNode }) {
  const [stores] = useState(() => sampleStores());
  useEffect(() => stores.agents?.start(), [stores]);
  const { captureQueue, sharedText } = stores;
  useEffect(() => {
    const account = { state: () => status.state, subscribe: () => nothing };
    const stops = [captureQueue.follow(account), sharedText.follow(account)];
    captureQueue.workspaces([sampleScope.workspaceId], [sampleScope.workspaceId]);
    return () => stops.forEach((stop) => stop());
  }, [captureQueue, sharedText]);
  const { bottom } = useSafeAreaInsets();
  return (
    <AccountContexts stores={stores} status={status}>
      {children}
      {/* The iOS sample scroll checks measure content against the native safe area. */}
      <View
        pointerEvents="none"
        accessible={false}
        testID="safe-area-bottom"
        style={{ position: "absolute", bottom: 0, left: 0, right: 0, height: bottom }}
      />
    </AccountContexts>
  );
}
