import { chatWords } from "@dohc/interface-words/notices";
import { useState, type ReactNode } from "react";
import {
  createSampleOutbox,
  createSampleWakes,
  createSampleWorkspace,
  sampleScope,
} from "../conversation/sample";
import { createDraftStore } from "../conversation/drafts";
import { demoMode } from "../demo";
import type { SignIn } from "../server/account";
import type { ServerClient } from "../server/client";
import type { Outbox } from "../server/outbox";
import { AccountContexts, type AccountStatus, type AccountStores } from "./AccountProvider";

// The sample build's account: signed in to no server, with one workspace open whose reads, wakes and outbox are the
// sample's, in memory (src/conversation/sample.ts). The server's chat screens read it as they read a real account.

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

const signIn: SignIn = {
  origin: sampleScope.origin,
  userId: sampleScope.accountId,
  email: "you@sample.dohc.invalid",
  client: inert<ServerClient>("server", { origin: sampleScope.origin }),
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
        role: "owner",
      },
    ],
    problem: null,
    pending: new Set(),
  },
  currentWorkspaceId: sampleScope.workspaceId,
  choosingWorkspace: false,
};

const sampleStores = (): AccountStores => ({
  account: inert("account"),
  signIn,
  outbox: inert<Outbox>("outbox", createSampleOutbox(demoMode)),
  // Design review only: `-dohcDemo read-only` shows the chats as a build without phone writes does.
  writesOn: demoMode !== "read-only",
  captureQueue: inert("capture queue"),
  data: createSampleWorkspace(demoMode),
  notices: null,
  direct: null,
  wakes: createSampleWakes(demoMode),
  runner: inert("app runner"),
  apps: null,
  collections: null,
  livePages: inert("live pages"),
  alerts: null,
  workspaceList: null,
  cacheRows: inert("cache"),
  drafts: createDraftStore(),
  chooseWorkspace: nothing,
  preloadWorkspace: nothing,
  reloadWorkspaces: nothing,
  setShowOnPhone: nothing,
});

export function SampleAccount({ children }: { children: ReactNode }) {
  const [stores] = useState(sampleStores);
  return (
    <AccountContexts stores={stores} status={status}>
      {children}
    </AccountContexts>
  );
}
