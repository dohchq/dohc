// Words for a workspace's published apps on the phone: Home's Apps, an app's review and its runner. The phone's, except
// where a desktop file is named. Strings with names or counts are functions, so no app builds a sentence from pieces.

export const appWords = {
  apps: "Apps",
  noApps: "No published apps yet.",
  appsFailed: (workspace: string) => `dohc could not read the apps in ${workspace}.`,
  published: (when: string) => `Published ${when}`,

  review: "Review app",
  /** The button beside an approved app on Home, which opens its review rather than the app. */
  reviewThis: (app: string) => `Review ${app}`,
  reviewFailed: "dohc could not read this app.",
  // OwnerAppPublication.tsx says "Approved on this device"; a phone's approval holds on every phone of the account.
  approvedOnPhones: "Approved on your phones",
  approveToOpen: "Approve it to open this version on your phones.",
  notApproved: "Not approved",
  cantOpenHere: "This app can't be opened on this phone yet.",
  approve: "Approve",
  approveAndOpen: "Approve and open",
  approving: "Approving…",
  open: "Open",
  revoke: "Revoke",
  revoking: "Revoking…",
  revokeTitle: (app: string) => `Revoke ${app}?`,
  revokeBody:
    "Every approved version of it closes on every phone, and needs approval again to open.",
  publishedBy: (agent: string) => `Published by ${agent}`,
  publishedByAgent: "Published by an agent",

  // A Member app: one a workspace member shared. Its review uses share-web's words (NamedApp.tsx).
  sharedBy: (person: string) => `Made by ${person}`,
  sharedByMember: "Made by a workspace member",
  updated: "Updated, review changes",
  /** Home's cue on an app whose newer version waits for a review, and its review's button where it can't open. */
  update: "Update",
  /** Home's button beside an approved app, which opens its newer version's review. */
  updateThis: (app: string) => `Update ${app}`,
  updateAndOpen: "Update and open",
  updating: "Updating…",
  /** Home's note on an app whose newer changes the owner's computer couldn't send to their phones. */
  notSentLatest: "Latest changes not sent",
  /** Home's row for an app the owner's computer couldn't send to their phones at all. */
  notSent: "Not sent from your computer. Open dohc there to see why.",
  approveChanges: "Approve changes",
  approveChangesAndOpen: "Approve changes and open",
  // A newer version of the owner's app, by the server's exact comparison with the version the phones approved.
  permissionsUnchanged: "Permissions unchanged",
  sameReach: "This update can reach the same things as the version you approved.",
  permissionsChanged: "Permissions changed",
  changedReach: "This update changes what the app can reach.",
  earlierVersions: "Earlier versions",
  earlierVersion: "Earlier version",
  restore: "Restore",
  restoreAndOpen: "Restore and open",
  restoring: "Restoring…",
  restoreNote:
    "Restores this earlier approved version on your phones. Files on your computer do not change.",
  restoreSameReach: "This version can reach the same things as your current approved version.",
  restoreChangedReach:
    "This version changes what the app can reach compared with your current approved version.",
  approvedOn: (when: string) => `Approved ${when}`,
  restoreFailed: "dohc could not restore this version.",
  newMark: "New",
  changedMark: "Changed",
  toReview: "Review",
  memberNote:
    "A workspace member made this app. It can only do what both of you can do, and only in these Collections.",
  reviewToOpen: "Review what it can do before you open it.",
  changedToOpen: "This app changed. Review it again before you open it.",
  allowedEverywhere: "Allowed for your account",
  allowAndOpen: "Allow and open",
  allowing: "Allowing…",
  allowFailed: "dohc could not allow this app.",
  access: (level: string) => `${level} access`,
  memberRevokeBody:
    "It closes on your phones and can't reach this workspace from any device until you review it again.",

  reach: "What it can reach",
  /** An app that requests nothing in the workspace. It may still reach other websites. */
  reachesNothing: "Nothing in this workspace.",
  readsRecords: "Reads records",
  changesRecords: "Can change records",
  fields: (names: string) => `Fields: ${names}`,
  sendsElsewhere: "An app can send what it reads, and what you enter in it, to other websites.",

  details: "Details",
  /** A version, by its source revision's first characters. */
  sourceRevision: (revision: string) => `Source ${revision}`,
  sourceNote: "The source this version was published from. It doesn't prove what runs.",
  sourceUnavailable: "This version's source isn't available.",
  sourceFailed: "dohc could not read this file.",

  changed: "This app changed. Review it again.",
  /** Under a review's buttons while they wait for a read of the app. */
  checkingForChanges: "Checking for changes…",
  approveFailed: "dohc could not approve this app.",
  revokeFailed: "dohc could not revoke this app.",
  openFailed: "dohc could not open this app.",
  // Its web process died, from a crash or the phone running short of memory.
  stopped: "This app stopped.",

  // A link the person tapped in an app, before it leaves dohc. The message is the link's host.
  // Android may hand the link to an installed app that owns the site, as Chrome does.
  openOutside: { ios: "Open in Safari?", android: "Open link?" },
} as const;
