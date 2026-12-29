import type { RunMessage } from "@dohc/workspace-contracts/conversation";
import type { ReportedAgent } from "@dohc/interface-words/notices";
import type { ChatAttachment } from "../server/workspaceReads";
import type { IdentityHue } from "../theme";

// A conversation's messages as the phone draws them, from the server's reads, this phone's outbox, or the sample.

export interface Author {
  readonly id: string;
  readonly name: string;
  readonly kind: "person" | "agent";
  /** People only: initials and colour. */
  readonly initials?: string;
  readonly hue?: string;
  /** Agents only: a connected agent, one dohc does not start, which shows the plug in place of the sparkle. */
  readonly connected?: boolean;
  /** Agents only: the agent's chosen identity colour; none takes the agent olive. */
  readonly agentHue?: IdentityHue;
  /** Your own agents only: the owner's display name, when it could be read. */
  readonly owner?: string;
  /** Connected agents only: what the agent's client reported about itself. */
  readonly reported?: ReportedAgent;
}

export type Segment =
  | { readonly text: string }
  | { readonly mention: string; readonly agent?: boolean }
  | {
      readonly file: string;
      readonly heading?: string;
      /** The file the message attached by this path, which keeps naming it after a rename. */
      readonly objectId?: string;
    }
  /** A work reference, `@[work:REF]`, which the server resolves to what it names. */
  | { readonly work: string };

/**
 * Where a message only this phone has stands, from its outbox record. `waiting`: never sent. `sending`: a request may
 * have reached the server. `stalled`: the server has answered pending for a long time. `saved`: the server has it, and
 * a read doesn't show it yet. `withheld`: kept on the phone, and nothing sends it until Send. `refused` and `missing`
 * are settled without the message, and say why.
 */
export type LocalState =
  | { readonly kind: "waiting" | "sending" | "held" | "stalled" | "withheld" }
  | { readonly kind: "saved"; readonly atMs?: number }
  | { readonly kind: "refused"; readonly reason: string }
  | { readonly kind: "missing" };

export interface LocalMark {
  readonly storageFull?: boolean;
  /** The outbox record's operation, which Send and Discard act on. */
  readonly operationId: string;
  readonly state: LocalState;
  /** A request may have reached the server, so Discard warns that it may still send. */
  readonly attempted: boolean;
  /** Withheld, but a commit that made it sendable may stand, so reopening the app may send it. */
  readonly maySendOnReopen?: boolean;
  /** The text as the outbox keeps it, which Send sends and Copy copies. */
  readonly body: string;
}

/** One emoji's reactions to a message. */
export interface Reaction {
  readonly emoji: string;
  readonly count: number;
  /** The account's own is among them, as the server has it or as this phone's latest reaction says. */
  readonly mine?: boolean;
  /** This phone's reaction with this emoji isn't settled yet. */
  readonly pending?: boolean;
  /** Who reacted, by display name, in the order the server gave them. */
  readonly authors?: readonly string[];
}

/**
 * A reaction of this phone's that needs the person: withheld, still sending, refused, for a message the server can't
 * find, or saved but shown otherwise by a read since.
 */
export interface ReactionMark {
  readonly emoji: string;
  /** The state the reaction asks for. */
  readonly state: "added" | "removed";
  readonly mark: LocalMark;
}

/**
 * Where a message's question or poll stands. `open`: it takes an answer. `held`: this phone keeps an answer withheld,
 * which its reply's Send or Discard settles, so it takes no other. `answering`: this phone's answer is on its way.
 * `answered`: the server, or this phone's saved answer, says it's answered. `lost`: the server took another answer
 * first; `winner` is that answer when a read shows it, and `replySent` says a read shows this phone's reply.
 * `chosen` is the poll's choice that state shows, or null.
 */
export type DecisionState =
  | { readonly kind: "open" | "held" }
  | {
      readonly kind: "answering" | "answered";
      readonly chosen: string | null;
      readonly declined?: boolean;
    }
  | {
      readonly kind: "lost";
      readonly chosen: string | null;
      readonly winner: { readonly name: string; readonly body: string } | null;
      readonly replySent: boolean;
    };

export interface Decision {
  /** A poll's choices, in its author's own words. A question has none. */
  readonly options: readonly string[];
  /** One explanation per choice, or null. Empty when the poll has none. */
  readonly details: readonly (string | null)[];
  readonly state: DecisionState;
}

export interface Message {
  readonly id: string;
  readonly threadId?: string;
  readonly author: Author;
  readonly at: string;
  /** Minutes since the epoch, or since a sample conversation's first message, for grouping. */
  readonly minute: number;
  /** A message a read gave: what decides whether it continues the run before it. */
  readonly run?: RunMessage;
  /** A post's title, drawn above its body. */
  readonly title?: readonly Segment[];
  /** A post, which a posts Group's feed draws as one. */
  readonly post?: true;
  /** Only this phone has it, and it's a reply that waits for the post or send that makes this message. */
  readonly waitsFor?: string;
  /** The direct parent as shown in this full thread, separate from the reply's own selectable text. */
  readonly replyContext?: string;
  readonly body: readonly Segment[];
  /** The files the server says the message attached, which its file links resolve against. */
  readonly attachments?: readonly ChatAttachment[];
  readonly reactions?: readonly Reaction[];
  readonly reactionMarks?: readonly ReactionMark[];
  /** By emoji, a reaction of this phone's that isn't settled: the record a tap cancels, or null while it waits. */
  readonly reactionsWaiting?: Readonly<Record<string, string | null>>;
  readonly replies?: {
    readonly count: number;
    readonly last: string;
  };
  /** The question or poll it asks, with this phone's answer over the server's state. */
  readonly decision?: Decision;
  /** The server deleted it: it keeps its author, time and replies, and shows nothing it held. */
  readonly deleted?: true;
  /** Only this phone has it, in its outbox: its state shows where the time would. */
  readonly local?: LocalMark;
  /**
   * Only this phone has it, and it's a post or send a reply can wait for: the outbox's record, the message the write
   * makes, and the thread the server named once it saved it.
   */
  readonly replyable?: {
    readonly operationId: string;
    readonly messageId: string;
    readonly threadId: string | null;
  };
}
