// Words for signing in to a server, and for the phone's Settings: the account, its sessions, its agents and
// which workspaces show on the phone. The desktop's where it has them (file named beside each); the rest are the
// phone's. Change them here, never in a copy.
// Strings with names or counts are functions, so no app builds a sentence from pieces.

/** Why a request to the server did not give an answer the app can use. */
export type ServerProblemKind = "offline" | "server-busy" | "refused" | "invalid";

export const accountWords = {
  // CloudLogin.tsx
  serverAddress: "Server address",
  serverAddressExample: "https://dohc.example.com",
  enterAddress: "Enter your server address.",
  enterHttps: "Enter an HTTPS server address.",
  enterAddressLike: "Enter a server address like https://dohc.example.com.",
  connectServer: "Connect server",
  connecting: "Connecting…",
  approveInBrowser: "Approve this device in your browser.",
  openBrowser: "Open browser",
  waitingForApproval: "Waiting for approval",
  denied: "The request was denied in the browser.",
  expired: "The code expired. Start again.",

  // The phone's.
  connectPhone: "Connect this phone",
  sameServer: "Use the same server as your computer to open your synced work.",
  scanOnComputer: "On a connected computer, look for Connect a phone in Settings.",
  checkServer: (host: string) => `Connect to ${host}?`,
  reconnecting: "Reconnecting to finish signing in…",
  finishingSignIn: "Finishing sign-in…",
  signingInTo: (server: string) => `Signing in to ${server}`,
  forgetFailed: "dohc could not delete the sign-in saved on this phone.",
  couldNotSignIn: (server: string) =>
    `${server} could not sign this phone in. Try again or contact its administrator.`,
  sessionEnded: (server: string) =>
    `${server} ended this phone's session. Connect again to continue.`,
  // Scanning the QR code a computer shows under Connect a phone, in its Settings.
  scanCode: "Scan code",
  scanHint: "Scan the code under Connect a phone in your computer's Settings.",
  notServerCode:
    "This code isn't a server address. Scan the code under Connect a phone in your computer's Settings.",
  insecureCode: "This code's server doesn't use HTTPS. Contact its administrator.",
  cameraOff: "dohc can't use the camera. Allow it in Settings.",
  cameraFailed: "dohc could not open the camera. Enter the server address instead.",
  openSettings: "Open Settings",
  problem: (kind: ServerProblemKind, server: string): string => {
    switch (kind) {
      case "offline":
        return `dohc could not reach ${server}. Check your connection.`;
      case "server-busy":
        return `${server} is busy. Try again later.`;
      case "refused":
        return `${server} refused the request.`;
      case "invalid":
        return `dohc could not read the answer from ${server}.`;
    }
  },

  settings: "Settings",
  server: "Server",
  access: "Access",
  signOut: "Sign out",
  signOutTitle: (server: string) => `Sign out of ${server}?`,
  /**
   * Sign out's body: what it deletes from the phone, messages not sent and ones that may still send, notes and photos for
   * Incoming, shared items, unsaved sketches, unsaved page edits and changes to Collections that haven't been confirmed,
   * or, when the phone can't read one of them, that it can't count them.
   */
  signOutBody: (
    counts: { readonly unsent: number; readonly maySend: number } | null,
    captures: number | null,
    sketches: number | null,
    pages: number | null,
    listChanges: number | null,
    shares: number | null = 0,
  ): string => {
    if (
      counts === null ||
      captures === null ||
      sketches === null ||
      pages === null ||
      listChanges === null ||
      shares === null
    )
      return "dohc could not check this phone for unsent messages, notes or photos for Incoming, shared items, unsaved sketches, unsaved page edits or changes to Collections. Signing out deletes any it has.";
    const { unsent, maySend } = counts;
    const lines = [
      unsent === 1
        ? "1 message hasn't been sent. Signing out deletes it."
        : unsent > 1
          ? `${unsent} messages haven't been sent. Signing out deletes them.`
          : null,
      maySend === 1
        ? "1 message may still send."
        : maySend > 1
          ? `${maySend} messages may still send.`
          : null,
      captures === 1
        ? "1 note or photo for Incoming hasn't been sent. Signing out deletes it."
        : captures > 1
          ? `${captures} notes or photos for Incoming haven't been sent. Signing out deletes them.`
          : null,
      sketches === 1
        ? "1 sketch has unsaved changes. Signing out deletes them."
        : sketches > 1
          ? `${sketches} sketches have unsaved changes. Signing out deletes them.`
          : null,
      pages === 1
        ? "1 page has unsaved edits. Signing out deletes them."
        : pages > 1
          ? `${pages} pages have unsaved edits. Signing out deletes them.`
          : null,
      listChanges === 1
        ? "1 change to a Collection hasn't been confirmed. Signing out deletes it from this phone."
        : listChanges > 1
          ? `${listChanges} changes to Collections haven't been confirmed. Signing out deletes them from this phone.`
          : null,
      shares === 1
        ? "1 item you shared to dohc hasn't been added. Signing out deletes it."
        : shares > 1
          ? `${shares} items you shared to dohc haven't been added. Signing out deletes them.`
          : null,
    ].filter((line) => line !== null);
    return lines.length > 0
      ? lines.join(" ")
      : "This phone stops reading your workspaces. Your work stays where it is.";
  },
  /** Sign out stopped because the phone couldn't delete its unsent messages safely; it stays signed in. */
  signOutFailed: "dohc could not delete the messages waiting on this phone, so it didn't sign out.",
  /**
   * On Connect, with Try again: a Sign out's delete failed on a phone already signed out, as after the server ended its
   * session. Only memory holds them back, so a relaunch keeps them.
   */
  signOutDeleteFailed:
    "dohc could not delete the messages waiting on this phone. They may send if you close dohc and sign in again.",
  /** On Connect: Sign out waits for the server to end this phone's session, and with Try again once it couldn't. */
  signingOut: "Signing out…",
  signOutUnfinished: (server: string) => `dohc could not finish signing out of ${server}.`,
  forgetOnPhone: "Forget on this phone",
  forgetOnPhoneTitle: (server: string) => `Forget your sign-in to ${server}?`,
  forgetOnPhoneBody: (ios: boolean) =>
    "You can connect to another server, but this phone won’t retry signing out. " +
    (ios
      ? "The old session may stay active and alerts may still arrive. "
      : "The old session may stay active. ") +
    "To end it, open Signed-in devices on another device signed in to that account and remove this phone.",
  signOutNotStarted: "dohc could not start signing out, so this phone is still signed in.",
  savedUnreadable: "dohc could not read what it saved on this phone.",
  /** Under it, when the saved sign-in stays unreadable. */
  signInAgain: "Sign in again",

  alerts: "Alerts",
  alertsDetail: "Mentions, direct messages, replies, and agent answers.",
  alertsUnavailable: (server: string) =>
    `${server} isn't set up to send alerts. Contact its administrator.`,
  alertsNeedPlayServices: "Alerts on this phone need Google Play services.",
  alertsNotRegistered: "Google did not register this phone for alerts. Try again.",
  alertsDenied: "dohc can't show alerts. Allow them in Settings.",
  alertsNotSaved: "dohc could not change alerts on this phone.",
  alertsAllow: "Allow alerts",
  alertsTurnOff: "Turn off",
  alertsThisPhone: "This phone",
  alertsAccountScope: "Applies to all phones signed in to this account.",
  alertsStatus: {
    on: "On",
    off: "Off",
    paused: "Paused",
    quietHours: "Quiet hours",
    muted: "Muted",
    blocked: "Blocked",
    needsAttention: "Needs attention",
    unavailable: "Unavailable",
  },
  alertsSchedule: "Pause and quiet hours",
  alertsPause: "Pause alerts",
  alertsPausedUntil: (until: string) => `Paused until ${until}`,
  alertsResume: "Resume",
  alertsPause30m: "For 30 minutes",
  alertsPause1h: "For 1 hour",
  alertsPause4h: "For 4 hours",
  alertsPause24h: "For 24 hours",
  alertsQuietHours: "Quiet hours",
  alertsQuietStarts: "Starts",
  alertsQuietEnds: "Ends",
  alertsQuietTimeZone: (zone: string) => `Times use ${zone}.`,
  alertsUseTimeZone: (zone: string) => `Use ${zone}`,
  alertsQuietSameTime: "Start and end times must be different.",
  alertsCategories: "Alert me for",
  alertsCategoryMention: "Mentions",
  alertsCategoryReply: "Replies",
  alertsCategoryAgent: "Agent answers",
  alertsDelivery: "Privacy and sound",
  alertsShowPreviews: "Show message previews",
  alertsPreviewsOn: "Includes sender, chat, and message text in alerts sent through Apple Push.",
  alertsPreviewsOff: "Keeps sender, chat, and message text out of Apple Push and the lock screen.",
  // The choice covers every phone on the account, and only Apple could read an iPhone's.
  alertsPreviewsOnAndroid:
    "Includes sender, chat, and message text. Google can't read it. Apple Push can, in alerts to your iPhones.",
  alertsPreviewsOffAndroid:
    "Keeps sender, chat, and message text off the lock screen, and out of Apple Push on your iPhones.",
  alertsSound: "Sound",
  alertsWorkspacesDetail: "Turn off a workspace to mute its alerts while keeping it on this phone.",
  alertsWorkspaceLabel: (workspace: string) => `Alerts for ${workspace}`,

  showOnPhone: "Show on phone",
  showOnPhoneLabel: (workspace: string) => `Show ${workspace} on phone`,
  unnamedWorkspace: "Unnamed workspace",
  noWorkspaces: (server: string) =>
    `No workspaces on ${server} yet. Turn on sync for one on your computer.`,
  noneShown: "No workspaces show on this phone. Turn on Show on phone in Settings.",
  /** A workspace that shows on the phone, but whose computer hasn't set up its sync, so the server can't open it. */
  notSyncedYet: "Not synced yet",
  noneSynced: "No workspace on this phone is synced yet. Turn on sync for one on your computer.",
  workspaces: "Workspaces",
  yourWorkspaces: "Your workspaces",

  // The devices themselves are named in devices.ts.
  signedInDevices: "Signed-in devices",
  thisPhone: "This phone",
  thisComputer: "This computer",
  thisBrowser: "This browser",
  otherDevices: "Other devices",
  noOtherDevices: "No other devices are signed in.",
  signedInOn: (when: string) => `Signed in ${when}`,
  lostDevice: "Lost one? Remove it so it can't reach your work on this server.",
  removeDevice: "Remove",
  removeDeviceUnconfirmed: (device: string) =>
    `dohc could not confirm that ${device} was removed. Check your connection, then try again.`,
  removeDeviceTitle: (device: string) => `Remove ${device}?`,
  /** What removing ends and what it leaves, for the kind of sign-in the server recorded. */
  removeDeviceBody: (input: {
    kind: "phone" | "desktop" | "browser" | null;
    when: string;
    server: string;
  }): string => {
    const signedIn = `It signed in ${input.when}.`;
    const until = "until someone signs in on it again";
    switch (input.kind) {
      case "phone":
        return `${signedIn} It stops getting alerts and can't open your work on ${input.server} ${until}. What it already saved can stay on it. Its browser may still be signed in, and can sign dohc back in. If you lost this phone, remove its browser too, or reset your password.`;
      case "desktop":
        return `${signedIn} It stops syncing and can't open your work on ${input.server} ${until}. Files already on it stay there. Agents you connected keep their own access.`;
      case "browser":
        return `${signedIn} It can't open your work on ${input.server} ${until}. A shared page already open in it can stay open for a few minutes, and apps you signed in to there from a shared link keep their own sign-in.`;
      case null:
        return `${signedIn} It can't open your work on ${input.server} ${until}. What it already saved can stay on it. If this is a phone, its browser may still be signed in, and can sign dohc back in. If you lost it, remove its browser too, or reset your password.`;
    }
  },

  agents: "Agents",
  noAgents: "No agents have signed in to this account.",
  agentStatus: { active: "Signed in", signedOut: "Signed out", removed: "Removed" },
  agentReach: (workspaces: readonly string[]) =>
    workspaces.length === 0 ? "Reaches no workspaces" : `Reaches ${workspaces.join(", ")}`,
  signOutAgentTitle: (agent: string) => `Sign out ${agent}?`,
  signOutAgentBody: "It stops reaching your workspaces until it signs in again.",
  removeActiveAgentTitle: (agent: string) => `Remove ${agent}?`,
  removeActiveAgentBody:
    "It signs out right away and stops reaching your workspaces. Its posts and changes stay in History. You can restore it signed out before you leave this screen.",
  removeAgent: "Remove",
  restoreAgent: "Restore",
  // PersonalAgentPage.tsx
  agentNameEmpty: "Enter an agent name.",
  agentNameTooLong: (limit: number) => `Use ${limit} characters or fewer.`,
  agentNameTaken: "Another agent has this name.",
  agentReachLevels: { none: "None", view: "View", comment: "Comment", edit: "Edit" },
  agentReachMeanings:
    "View reads files and chats. Comment also posts in chats and Comments. " +
    "Edit also changes Collections, and pages you have opened in dohc where the server hosts them, but no other files.",
  agentOutsideDohc: (agent: string) =>
    `${agent} runs outside dohc. dohc limits what it reaches here, not what it does elsewhere.`,
  agentReachChanged: (agent: string) => `What ${agent} can reach changed. Check it and save again.`,
  agentReachLimit: (limit: number) => `Choose up to ${limit} workspaces.`,
  agentNoReachable: (server: string, agent: string) =>
    `Sync a workspace to ${server} to let ${agent} reach it.`,
  agentGoneReach: "Reaches nothing here anymore.",
  agentGoneWorkspaces: "No longer in your account",
  agentColorLabel: (agent: string) => `Color of ${agent}`,
  agentLevelIn: (agent: string, workspace: string) => `What ${agent} can do in ${workspace}`,
  removeFromReach: (workspace: string, agent: string) =>
    `Remove ${workspace} from what ${agent} can reach`,
  // The phone's
  agentName: "Name",
  agentColor: "Color",
} as const;
