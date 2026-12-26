import { TokenBucketLimiter } from "@dohc/service-http";
import { relayError } from "./errors";

export interface AppBackendAdmissionScope {
  dataset: string;
  participant: string;
  link?: string;
  /** The account that owns the workspace, when it is the one asking. Null for anyone else. */
  owner: string | null;
  /** The owner shared this list with them by name, and the server has checked their sign-in and grant. */
  invited?: boolean;
}
type Rate = { capacity: number; refillPerSecond: number };
export interface AppBackendAdmissionLimits {
  participant: Rate;
  invited: Rate;
  link: Rate;
  participantFile: Rate;
  linkFile: Rate;
  dataset: Rate;
  global: Rate;
  organizer: Rate;
  organizerAccount: Rate;
  maxKeys: number;
  maxPending: number;
  /** Owner requests at once for one account, and for every account together. */
  maxOrganizerPending: number;
  maxOrganizersPending: number;
  maxParticipantPending: number;
  /** Uploads at once by people who don't own the workspace. */
  maxUploads: number;
  /** Uploads at once by owners, one for each account. */
  maxOrganizerUploads: number;
  /** Exports and imports at once for one account, and for every account together. */
  maxRecovery: number;
  maxRecoveries: number;
}
export const DEFAULT_APP_BACKEND_ADMISSION_LIMITS: AppBackendAdmissionLimits = {
  participant: { capacity: 30, refillPerSecond: 0.5 },
  // An edit is two requests, a save and a read, so one edit a second stays under this.
  invited: { capacity: 60, refillPerSecond: 2 },
  link: { capacity: 600, refillPerSecond: 10 },
  participantFile: { capacity: 120, refillPerSecond: 4 },
  linkFile: { capacity: 1200, refillPerSecond: 20 },
  dataset: { capacity: 1200, refillPerSecond: 20 },
  global: { capacity: 2400, refillPerSecond: 40 },
  // The owner's window sends one request a change, so quick typing and pasting stay under these.
  organizer: { capacity: 600, refillPerSecond: 20 },
  organizerAccount: { capacity: 1200, refillPerSecond: 40 },
  maxKeys: 2048,
  maxPending: 64,
  maxOrganizerPending: 8,
  maxOrganizersPending: 64,
  maxParticipantPending: 4,
  maxUploads: 4,
  maxOrganizerUploads: 4,
  maxRecovery: 1,
  maxRecoveries: 4,
};

export function createAppBackendAdmission(overrides: Partial<AppBackendAdmissionLimits> = {}) {
  const limits = { ...DEFAULT_APP_BACKEND_ADMISSION_LIMITS, ...overrides };
  for (const value of Object.values(limits)) {
    if (typeof value === "number") {
      if (!Number.isSafeInteger(value) || value < 1)
        throw new TypeError("Invalid app admission limit.");
    } else if (
      !value ||
      !Number.isSafeInteger(value.capacity) ||
      value.capacity < 1 ||
      !Number.isFinite(value.refillPerSecond) ||
      value.refillPerSecond <= 0
    )
      throw new TypeError("Invalid app admission rate.");
  }
  const bucket = (rate: Rate, keys = limits.maxKeys) =>
    new TokenBucketLimiter(rate.capacity, rate.refillPerSecond, keys);
  const participant = bucket(limits.participant),
    invited = bucket(limits.invited),
    link = bucket(limits.link),
    participantFile = bucket(limits.participantFile),
    linkFile = bucket(limits.linkFile),
    dataset = bucket(limits.dataset);
  const global = bucket(limits.global, 1),
    organizer = bucket(limits.organizer),
    organizerAccount = bucket(limits.organizerAccount);
  // Only admitted requests occupy these maps; entries disappear when their last request completes.
  const participants = new Map<string, number>();
  // An upload holds only its upload slot while its body arrives, one per participant.
  const uploaders = new Set<string>();
  let pending = 0,
    uploads = 0;
  // An owner's work is counted for the account, across its workspaces, apps and sign-ins.
  const owners = accountSlots(limits.maxOrganizerPending, limits.maxOrganizersPending),
    ownerUploads = accountSlots(1, limits.maxOrganizerUploads),
    recoveries = accountSlots(limits.maxRecovery, limits.maxRecoveries);
  return (scope: AppBackendAdmissionScope, action: string, nowMs: number): (() => void) => {
    const participantKey = JSON.stringify([scope.dataset, scope.participant]);
    const count = participants.get(participantKey) ?? 0;
    const recovering = action === "restore" || action === "export";
    const uploading = action === "upload";
    const fileRead = action === "app-file";
    const { owner } = scope;
    if (!uploading && count >= limits.maxParticipantPending) throw refusal(owner);
    if (owner !== null) (uploading ? ownerUploads : owners).check(owner);
    else if (
      uploading
        ? uploads >= limits.maxUploads || uploaders.has(scope.participant)
        : pending >= limits.maxPending
    )
      throw refusal(owner);
    if (recovering) recoveries.check(owner ?? scope.participant);
    if (owner !== null) {
      if (!organizer.allow(participantKey, nowMs) || !organizerAccount.allow(owner, nowMs))
        throw refusal(owner);
    } else if (
      !(fileRead ? participantFile : scope.invited ? invited : participant).allow(
        participantKey,
        nowMs,
      ) ||
      (scope.link !== undefined && !(fileRead ? linkFile : link).allow(scope.link, nowMs)) ||
      !dataset.allow(scope.dataset, nowMs) ||
      !global.allow("global", nowMs)
    )
      throw refusal(owner);
    const releases: (() => void)[] = [];
    if (owner !== null) releases.push((uploading ? ownerUploads : owners).take(owner));
    if (recovering) releases.push(recoveries.take(owner ?? scope.participant));
    if (!uploading) {
      participants.set(participantKey, count + 1);
      if (owner === null) pending++;
    } else if (owner === null) {
      uploads++;
      uploaders.add(scope.participant);
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (const release of releases) release();
      if (!uploading) {
        const remaining = participants.get(participantKey)! - 1;
        if (remaining) participants.set(participantKey, remaining);
        else participants.delete(participantKey);
        if (owner === null) pending--;
      } else if (owner === null) {
        uploads--;
        uploaders.delete(scope.participant);
      }
    };
  };
}

/** Asking too fast or too much at once. An owner's app and its computer are told when to ask again. */
function refusal(owner: string | null) {
  const refused = relayError("link_read_rate_limited");
  if (owner !== null) refused.retryAfterSeconds = 1;
  return refused;
}

/** Slots each account holds up to its own limit, under one ceiling for the server. */
function accountSlots(perAccount: number, ceiling: number) {
  const held = new Map<string, number>();
  let total = 0;
  return {
    /** Refuses the account for its own limit, or says the server is busy when every slot is taken. */
    check(account: string) {
      if ((held.get(account) ?? 0) >= perAccount) throw refusal(account);
      if (total >= ceiling) throw relayError("server_busy");
    },
    take(account: string) {
      held.set(account, (held.get(account) ?? 0) + 1);
      total++;
      return () => {
        const left = held.get(account)! - 1;
        if (left) held.set(account, left);
        else held.delete(account);
        total--;
      };
    },
  };
}
