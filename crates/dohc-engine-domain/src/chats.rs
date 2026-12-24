//! [`LinkedChatStore`]: the chats domain over the storage core.
//!
//! The chat surface is channels, threads, messages, per-thread read state,
//! receiver-private follows, personal feed, bookmarks, and the durable agent
//! dispatch ledger. It is composed on the storage seam like the versioning
//! domain: reads go through [`EngineStore::read_with`], and every compound
//! mutation goes through [`EngineStore::write_with`], so it commits in one
//! `BEGIN IMMEDIATE` transaction. Storage owns the connection, open ritual,
//! transaction boundary, and the crash fault seam. This crate owns what a
//! channel, thread, message, read cursor, follow, bookmark, and dispatch claim
//! mean.
//!
//! Content identity is caller-supplied: `channel_id`, `thread_id`,
//! `message_id`, and `run_id` are inputs, as `object_id` and `moment_id` are
//! in the versioning domain. This lets the differential harness pin exact
//! rows. Local replication origins are store-owned and initialized lazily.
//! Bookmark ids are derived deterministically from their owner and target.
//!
//! Parity-critical surfaces, validated against real TS output:
//! - [`channel_slug_for_name`]: NFC + lowercase + dash-collapse slug. A rename
//!   never forks channel state (durable rows key on `channel_id`; the slug is
//!   a lookup alias).
//! - [`linked_chat_projection_path`]: NFC projection fields feed a
//!   `sha256` + base32-lowercase digest into `.dohc/chats/v1-<b32>.md`. An NFD
//!   input yields the byte-identical path as the NFC input.
//! - [`encode_feed_cursor`] / [`decode_feed_cursor`]: unpadded base64url of a
//!   JSON `[createdAtMs, messageId]` body. A TS-minted cursor round-trips; any
//!   decode/shape failure fails closed as `invalid-follow-target`.

mod deleted;
mod dispatch;
mod late;
mod open_questions;
mod pending_replay;
mod reactions;
mod receipts;
mod stream;
mod thread_projection;

pub use deleted::{
    DeletedMessageLine, MESSAGE_DELETE_OP_KIND, MESSAGE_DELETE_ORIGIN_PREFIX,
    MESSAGE_TOMBSTONE_OP_KIND, deleted_message, erase_deleted_message, insert_deleted_message,
    record_message_delete,
};
pub use late::{
    ArrivedMessage, LateMessageIds, PageMark, PageReads, PageRecord, apply_account_thread_read,
    record_late_message,
};
pub use open_questions::{OPEN_QUESTIONS_MAX, OpenQuestion, OpenQuestions};
pub use pending_replay::{
    replay_pending_chat_coordinates_for_change, replay_ready_pending_chat_coordinates,
};
pub use reactions::{
    is_reaction_emoji_verbatim, normalize_reaction_agent_id, normalize_reaction_author_id,
    reaction_id_for,
};
pub use receipts::{
    ChatCoordinatePublication, ChatCoordinateState, ChatStageOutcome, ChatStagePublication,
    ChatStageReceipt, MAX_PUBLICATION_STAGE_KEYS,
};
pub use stream::{
    AGENT_REPLY_EXCERPT_CHARS, STREAM_LIMIT_DEFAULT, StreamAgentReply, StreamAgentRequest,
    StreamAgentRequestState, StreamItem, StreamPage, StreamPosition, StreamPost, StreamReplier,
    ThreadWithChannel, ThreadWork,
};
pub use thread_projection::{linked_chat_projection_path, render_chat_thread_projection};

use crate::automations::claim_group_message_in_tx;
use crate::error::DomainError;
use crate::store::hash_fields;
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use dohc_engine_storage::{EngineStore, FaultInjector, StorageError, TxnOutcome, hex};
use late::{FIRST_LATE_ORDER, LATE_UNREAD_COUNT, LEAVES_THIS_COPY, LateCover, late_for_agent};
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use unicode_normalization::UnicodeNormalization as _;

/// The auto-created default channel's display name.
pub const GENERAL_CHANNEL_NAME: &str = "general";
/// Deterministic cross-machine wire id for the auto-created `general` channel,
/// so independently minted rows converge as one channel under sync.
pub const GENERAL_CHANNEL_WIRE_ID: &str = "channel_wire_general_v1";
/// The channel id every computer gives the General chat it creates, so a
/// link to General made on one of a person's computers opens on the others.
/// It is never a wire id.
pub const GENERAL_CHANNEL_ID: &str = "channel-general";
/// An agent's chat's channel id is this prefix and the agent id.
const AGENT_CHANNEL_ID_PREFIX: &str = "channel-agent-";
/// The relay names a personal agent's chat with this prefix and the agent id.
const PERSONAL_AGENT_CHANNEL_ID_PREFIX: &str = "personal-dm:";
/// The default agent's chat's display name. Another agent's chat is named
/// after that agent when it is created.
pub const AGENT_CHANNEL_NAME: &str = "My agent";
/// Deterministic cross-machine wire id for the default agent's chat. Another
/// agent's chat adds `_<agent id>`.
pub const AGENT_CHANNEL_WIRE_ID: &str = "channel_wire_agent_v1";
/// The id of the agent a settings file starts with. Agent work from before
/// agents had ids belongs to it.
pub const DEFAULT_AGENT_ID: &str = "default";
/// An agent chat's slug, and every slug that starts with it and a dash, is
/// reserved for agent chats.
const AGENT_CHANNEL_SLUG: &str = "my-agent";
const MAX_WAKE_AGENTS: usize = 64;
/// Workspace-only emptiness probe used to skip the full pending replay scan.
pub const PENDING_CHAT_WORKSPACE_EXISTS_SQL: &str = "\
SELECT EXISTS( \
  SELECT 1 FROM chat_pending_replication \
  WHERE workspace_id=?1 LIMIT 1)";
/// The default linked-chat projection kind (`linkedChatStore.ts:90`).
pub const LINKED_CHAT_PROJECTION_KIND: &str = "thread";

/// Message body byte cap (64 KiB UTF-8, `normalizeBody`).
pub const MAX_MESSAGE_BODY_BYTES: usize = 64 * 1024;
/// A link message's body byte cap, below the general one.
pub const MAX_LINK_MESSAGE_BODY_BYTES: usize = 8_000;
/// The relay names every link message with this prefix; no other message may
/// use it, so no device can take a link post's id first.
pub const LINK_MESSAGE_ID_PREFIX: &str = "link-message:";
/// The relay names a link post's new thread with this prefix and writes it
/// under the link holder's origin; a thread from any other origin may not use it.
pub const LINK_THREAD_ID_PREFIX: &str = "link-thread:";
/// The relay's origin for one link holder's posts.
pub const LINK_ORIGIN_PREFIX: &str = "relay:share-link:";
pub const PERSONAL_AGENT_ORIGIN_PREFIX: &str = "relay:personal-agent:";
/// The relay names a personal agent's messages and new threads with these
/// prefixes; no other message or thread may use them.
pub const PERSONAL_MESSAGE_ID_PREFIX: &str = "personal-message:";
pub const PERSONAL_THREAD_ID_PREFIX: &str = "personal-thread:";
/// Every personal agent's id starts with this. A settings file can't use it,
/// so only the agent's relay origin names one as an author.
pub const PERSONAL_AGENT_ID_PREFIX: &str = "p-";
/// The payload field that declares a record owner-private: it changes only
/// the named account's own state, and a copy can leave it out without changing
/// shared content, permissions, history, or any other record's meaning. A
/// reader that doesn't know such a record's kind keeps it quietly and applies
/// it once it does. The relay admits the field only on the kinds it registers
/// as owner-private, and only naming the account that pushed the record.
pub const OWNER_PRIVATE_MARKER: &str = "ownerPrivateAccountId";
const MAX_THREAD_TITLE_CHARS: usize = 200;
const MAX_CHANNEL_NAME_CHARS: usize = 80;
/// Group purpose char cap: one line.
const MAX_CHANNEL_PURPOSE_CHARS: usize = 200;
/// A poll holds at most this many choices, each one line of at most this
/// many characters.
const MAX_POLL_OPTIONS: usize = 12;
const MAX_POLL_OPTION_CHARS: usize = 200;
const MAX_POLL_OPTION_DETAIL_CHARS: usize = 300;
const MAX_CHANNEL_FOLDER_PATH_CHARS: usize = 512;
const MAX_DISPLAY_NAME_CHARS: usize = 200;
/// Opaque relay user-id char cap (`normalizeAuthorUserId`).
const MAX_AUTHOR_USER_ID_CHARS: usize = 200;
/// Stable file-object ids are trimmed and bounded like `normalizeObjectId`.
const MAX_ATTACHMENT_OBJECT_ID_UTF16_UNITS: usize = 200;
/// Section-heading fields use the production attachment bounds.
const MAX_ATTACHMENT_HEADING_TEXT_UTF16_UNITS: usize = 300;
const MAX_ATTACHMENT_HEADING_ANCHOR_UTF16_UNITS: usize = 400;
/// Opening-message preview bound used by channel summaries.
const OPENING_MESSAGE_BODY_SNIPPET_UTF16_UNITS: usize = 500;
const MAX_FEED_CURSOR_LEN: usize = 512;
const MAX_FEED_CURSOR_MESSAGE_ID_CHARS: usize = 256;
/// Maximum UTF-8 bytes available to a message id in a worst-case feed cursor.
/// A 512-byte unpadded-base64url value decodes to at most 384 bytes. The JSON
/// `[i64::MIN,"id"]` framing costs exactly 25 bytes (20 timestamp bytes plus
/// `[`, `,"`, and `"]`), leaving 359 bytes for the unescaped id.
const MAX_FEED_CURSOR_MESSAGE_ID_BYTES: usize = (MAX_FEED_CURSOR_LEN / 4) * 3 - 25;
/// Required dispatch ids are trimmed before storage and bounded like the TS
/// store's JavaScript strings (UTF-16 code units).
const MAX_DISPATCH_ID_UTF16_UNITS: usize = 512;
/// Replicated chat identifiers use the sync payload validator's UTF-16 and
/// UTF-8 bounds.
const MAX_REPLICATED_CHAT_ID_UTF16_UNITS: usize = 256;
const MAX_REPLICATED_CHAT_ID_UTF8_BYTES: usize = 512;
/// Sentinel message id for the synthetic per-thread header FTS row.
pub const CHAT_THREAD_HEADER_MESSAGE_ID: &str = "__thread__";
/// Untitled-thread snippet cap (`THREAD_SNIPPET_TITLE_MAX_CHARS`).
pub const THREAD_SNIPPET_TITLE_MAX_CHARS: usize = 80;
/// Untitled-thread fallback (`UNTITLED_THREAD_FALLBACK_TITLE`).
const UNTITLED_THREAD_FALLBACK_TITLE: &str = "New chat";
const FEED_LIMIT_MAX: i64 = 100;
const FEED_LIMIT_DEFAULT: i64 = 20;
/// Hard upper bound on a single [`LinkedChatStore::list_messages`] page. A caller
/// asking for more is clamped to this; the returned `next_after_message_order`
/// cursor pages the rest. Keeps every read bounded.
pub const MAX_MESSAGE_PAGE: i64 = 500;
/// Maximum rows in one convenience list read. Channel and follow RPC lists
/// use bounded keyset pages to continue beyond it.
const MAX_LIST_ROWS: i64 = 10_000;
/// base32 lowercase (RFC 4648, no padding) alphabet (`linkedChatStore.ts:557`).
const BASE32_LOWERCASE_ALPHABET: &[u8; 32] = b"abcdefghijklmnopqrstuvwxyz234567";

/// A chat channel kind.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChatChannelKind {
    Channel,
    Dm,
    Agent,
}

impl ChatChannelKind {
    pub fn as_str(self) -> &'static str {
        match self {
            ChatChannelKind::Channel => "channel",
            ChatChannelKind::Dm => "dm",
            ChatChannelKind::Agent => "agent",
        }
    }
    fn from_db(raw: &str) -> Result<Self, DomainError> {
        match raw {
            "channel" => Ok(ChatChannelKind::Channel),
            "dm" => Ok(ChatChannelKind::Dm),
            "agent" => Ok(ChatChannelKind::Agent),
            _ => Err(DomainError::StateCorrupt {
                reason: "chat channel has an unknown kind",
            }),
        }
    }
}

/// What a group holds: posts, one running chat, or both.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ChatChannelType {
    #[default]
    Posts,
    Chat,
    Both,
}

impl ChatChannelType {
    pub fn as_str(self) -> &'static str {
        match self {
            ChatChannelType::Posts => "posts",
            ChatChannelType::Chat => "chat",
            ChatChannelType::Both => "both",
        }
    }
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "posts" => Some(ChatChannelType::Posts),
            "chat" => Some(ChatChannelType::Chat),
            "both" => Some(ChatChannelType::Both),
            _ => None,
        }
    }
    fn from_db(raw: &str) -> Result<Self, DomainError> {
        Self::parse(raw).ok_or(DomainError::StateCorrupt {
            reason: "chat channel has an unknown type",
        })
    }
}

/// The group fields a creator sets beyond name and kind. All default: a
/// bare channel is a posts group with no purpose and no folder.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ChannelGroup {
    pub channel_type: ChatChannelType,
    pub purpose: String,
    /// The workspace-relative folder the group's files live in. `None` for
    /// `dm` and `agent` channels, and for channels older than the groups
    /// migration.
    pub folder_path: Option<String>,
}

/// A chat message author kind. An automation writes only through the
/// automation executor, which names itself with [`ChatMessageAutomation`].
/// A link holder writes only through the relay, which names the link with
/// [`ChatMessageLinkAuthor`]; no write on this computer is a link message.
/// Reactions stay human or agent.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChatActorKind {
    Human,
    Agent,
    Automation,
    Link,
}

impl ChatActorKind {
    pub fn as_str(self) -> &'static str {
        match self {
            ChatActorKind::Human => "human",
            ChatActorKind::Agent => "agent",
            ChatActorKind::Automation => "automation",
            ChatActorKind::Link => "link",
        }
    }
    fn from_db(raw: &str) -> Result<Self, DomainError> {
        match raw {
            "human" => Ok(ChatActorKind::Human),
            "agent" => Ok(ChatActorKind::Agent),
            "automation" => Ok(ChatActorKind::Automation),
            "link" => Ok(ChatActorKind::Link),
            _ => Err(DomainError::StateCorrupt {
                reason: "chat message has an unknown author kind",
            }),
        }
    }
}

/// The share link a link holder posted through: the relay-minted link grant
/// and link principal. The message's display name is the name the holder
/// had set when the relay wrote it. A link message names no account. An
/// agent that signed in with the link also names its agent connection; the
/// link principal stays the authority.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatMessageLinkAuthor {
    pub grant_id: String,
    pub principal_id: String,
    pub agent_connection_id: Option<String>,
}

/// A durable chat channel row.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatChannel {
    pub workspace_id: String,
    pub channel_id: String,
    pub name: String,
    pub slug: String,
    pub kind: ChatChannelKind,
    pub group: ChannelGroup,
    /// The agent whose chat this is. Set on, and only on, an agent chat.
    pub agent_id: Option<String>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

/// A channel row plus derived thread/unread aggregates for channel listings.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatChannelSummary {
    pub channel: ChatChannel,
    pub thread_count: i64,
    pub unread_count: i64,
    /// The channel's canonical wire id, the same value `get_channel_wire_id`
    /// returns. `None` when the channel has no wire mapping.
    pub wire_id: Option<String>,
}

/// Which lane a channel thread sits in. The posts lane is the feed; the
/// chat lane is the group's one running conversation, kept out of the
/// feed and the post list.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ChatThreadLane {
    #[default]
    Posts,
    Chat,
}

impl ChatThreadLane {
    pub fn as_str(self) -> &'static str {
        match self {
            ChatThreadLane::Posts => "posts",
            ChatThreadLane::Chat => "chat",
        }
    }
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "posts" => Some(ChatThreadLane::Posts),
            "chat" => Some(ChatThreadLane::Chat),
            _ => None,
        }
    }
    fn from_db(raw: &str) -> Result<Self, DomainError> {
        Self::parse(raw).ok_or(DomainError::StateCorrupt {
            reason: "chat thread has an unknown lane",
        })
    }
}

/// A durable chat thread row.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatThread {
    pub workspace_id: String,
    pub thread_id: String,
    pub title: String,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    pub lane: ChatThreadLane,
    pub channel_id: Option<String>,
    pub linked_object_id: Option<String>,
    pub linked_path_hint: Option<String>,
    pub linked_at_ms: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileChatThread {
    pub thread: ChatThread,
    pub quote: Option<String>,
}

pub const COMMENT_QUOTE_MAX_CHARS: usize = 1_000;

pub fn opening_comment_quote(body: &str) -> Option<(String, &str)> {
    let mut raw = String::new();
    let mut rest = body;
    while let Some(quoted) = rest.strip_prefix('>') {
        let (line, after) = quoted.split_once('\n').unwrap_or((quoted, ""));
        raw.push_str(line.strip_prefix(' ').unwrap_or(line));
        raw.push('\n');
        rest = after;
    }
    let mut quote = String::with_capacity(raw.len());
    let mut chars = raw.chars().peekable();
    let mut in_ws = false;
    while let Some(mut ch) = chars.next() {
        if ch == '\\'
            && let Some(&escaped) = chars.peek().filter(|next| next.is_ascii_punctuation())
        {
            chars.next();
            ch = escaped;
        }
        if ch.is_whitespace() {
            in_ws = true;
            continue;
        }
        if in_ws && !quote.is_empty() {
            quote.push(' ');
        }
        in_ws = false;
        quote.push(ch);
    }
    if quote.is_empty() {
        return None;
    }
    if let Some((cut, _)) = quote.char_indices().nth(COMMENT_QUOTE_MAX_CHARS) {
        quote.truncate(cut);
        quote.truncate(quote.trim_end().len());
    }
    Some((quote, rest.trim_start()))
}

/// Which automation wrote a message on this computer, and the chain depth of
/// that write. It never leaves this computer: a message another computer's
/// automation wrote arrives without it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatMessageAutomation {
    /// `collection:<collection id>#<automation id>`.
    pub automation_id: String,
    /// One more than the depth of the change that triggered the automation.
    pub chain_depth: u32,
}

/// What an agent says about itself: the product and version its MCP client
/// names in the handshake, and the model the agent states. dohc can't check
/// any of it, so it is only ever shown as reported. Absent means unknown.
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatReportedAgent {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub product: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
}

/// Where an agent says its work stands.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ChatWorkStatus {
    Working,
    Waiting,
    Done,
    Failed,
    Stopped,
}

impl ChatWorkStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Working => "working",
            Self::Waiting => "waiting",
            Self::Done => "done",
            Self::Failed => "failed",
            Self::Stopped => "stopped",
        }
    }
}

/// What an agent reports about work it does outside dohc, such as a thread in
/// another product or a pull request: where the work stands, and a link to
/// it. dohc can't check either, so they are only ever shown as reported. A
/// thread's Work card shows its newest report.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatWorkReport {
    pub status: ChatWorkStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
}

/// A durable chat message row.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatMessage {
    /// This device's serialized local admission key. Never journaled.
    pub author_actor_key: Option<String>,
    pub workspace_id: String,
    pub thread_id: String,
    pub message_id: String,
    pub message_order: i64,
    pub author_kind: ChatActorKind,
    pub author_display_name: String,
    pub author_owner_display_name: Option<String>,
    pub author_user_id: Option<String>,
    pub parent_message_id: Option<String>,
    pub origin: Option<String>,
    pub body: String,
    pub created_at_ms: i64,
    /// Set on a message this computer's automation wrote.
    pub automation: Option<ChatMessageAutomation>,
    /// Set on, and only on, a link message.
    pub link_author: Option<ChatMessageLinkAuthor>,
    /// The agent in Settings that wrote the message. Provenance only.
    pub author_agent_id: Option<String>,
    /// What the agent reported about itself. Only an agent message has one.
    pub author_reported: Option<ChatReportedAgent>,
    /// What the agent reported about its work. Only an agent message has one.
    pub work: Option<ChatWorkReport>,
    /// Authoritative attachment hydration. This is always present, including
    /// as an empty vector, at the domain and RPC boundaries.
    pub attachments: Vec<ChatAttachment>,
    /// When the relay deleted the message. A deleted message has an empty body.
    pub deleted_at_ms: Option<i64>,
}

/// The caller's authorization result for naming a linked file in a read-only
/// thread projection. Denied and unknown deliberately render identically.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ChatProjectionFileAccess {
    Allowed(String),
    Denied,
    Unknown,
}

/// A complete read-only thread projection. Projections are never persisted.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatThreadProjection {
    pub path: String,
    pub read_only: bool,
    pub thread_id: String,
    pub text: String,
}

/// The state of one reaction LWW cell.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChatReactionState {
    Added,
    Removed,
}

impl ChatReactionState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Added => "added",
            Self::Removed => "removed",
        }
    }

    fn from_db(raw: &str) -> Result<Self, DomainError> {
        match raw {
            "added" => Ok(Self::Added),
            "removed" => Ok(Self::Removed),
            _ => Err(DomainError::StateCorrupt {
                reason: "chat reaction has an unknown state",
            }),
        }
    }
}

/// One durable reaction LWW cell.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatReaction {
    pub reaction_id: String,
    pub thread_id: String,
    pub message_id: String,
    pub emoji: String,
    pub author_id: String,
    pub author_kind: ChatActorKind,
    /// The agent in Settings that reacted. Only an agent's reaction has one.
    pub author_agent_id: Option<String>,
    pub author_display_name: String,
    pub state: ChatReactionState,
    pub at_ms: i64,
}

/// The state of one decision LWW cell.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChatDecisionState {
    Open,
    Resolved,
}

impl ChatDecisionState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Open => "open",
            Self::Resolved => "resolved",
        }
    }

    fn from_db(raw: &str) -> Result<Self, DomainError> {
        match raw {
            "open" => Ok(Self::Open),
            "resolved" => Ok(Self::Resolved),
            _ => Err(DomainError::StateCorrupt {
                reason: "chat decision has an unknown state",
            }),
        }
    }
}

/// One durable decision LWW cell.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatDecision {
    pub thread_id: String,
    pub message_id: String,
    pub state: ChatDecisionState,
    pub resolved_by_message_id: Option<String>,
    pub at_ms: i64,
    /// A poll's choices, in order. Empty for a bare question.
    pub options: Vec<String>,
    /// A short explanation for each choice, in the same order. Empty when the
    /// poll has none.
    pub option_details: Vec<Option<String>>,
    /// The choice the answer named, when the poll had choices.
    pub chosen_option: Option<String>,
}

/// A durable file attachment / file mention target.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatAttachment {
    pub attachment_id: String,
    pub thread_id: String,
    pub message_id: String,
    pub object_id: Option<String>,
    pub path_hint: Option<String>,
    pub heading_text: Option<String>,
    pub heading_anchor: Option<String>,
    pub heading_occurrence: Option<i64>,
    pub created_at_ms: i64,
}

/// One indexed `@handle` occurrence, hydrated through its authoritative
/// message and thread at read time.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatMention {
    pub thread_id: String,
    pub message_id: String,
    pub handle: String,
    pub author_kind: ChatActorKind,
    pub created_at_ms: i64,
}

/// A message that asked one agent, which that agent has not read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatAgentRequest {
    pub thread_id: String,
    pub message_id: String,
    pub author_kind: ChatActorKind,
    pub created_at_ms: i64,
}

/// An unread request with what a waiting agent shows of it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatAgentRequestDetail {
    pub request: ChatAgentRequest,
    /// The Group that holds the thread. A file's thread has none.
    pub channel: Option<ChatAgentRequestChannel>,
    pub author_display_name: String,
    pub body: String,
}

/// The Group a request was posted in.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatAgentRequestChannel {
    pub channel_id: String,
    pub kind: ChatChannelKind,
    pub name: String,
    pub slug: String,
    pub purpose: String,
}

/// The per-thread read cursor (server-owned monotonic register + CAS revision).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatThreadReadState {
    pub workspace_id: String,
    pub thread_id: String,
    pub last_read_sequence: i64,
    pub revision: i64,
    pub updated_at_ms: i64,
}

/// A channel-less file thread whose message aggregate is ahead of the human
/// read cursor.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UnreadFileThread {
    pub thread_id: String,
    pub message_count: i64,
    pub last_read_sequence: i64,
}

/// The agent's message-coordinate read cursor (separate from the human
/// sequence cursor above).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatAgentReadState {
    pub workspace_id: String,
    pub thread_id: String,
    pub last_read_created_at_ms: i64,
    pub last_read_message_id: String,
    pub revision: i64,
    pub updated_at_ms: i64,
}

/// An unread thread paired with the latest human-message coordinate that
/// determines its descending page order.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentUnreadThreadRow {
    pub thread: ChatThread,
    pub last_read_created_at_ms: i64,
    pub last_read_message_id: String,
    pub latest_created_at_ms: i64,
    pub latest_message_id: String,
}

/// A follow target kind.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FollowTargetKind {
    Person,
    Agent,
    Channel,
    Thread,
}

impl FollowTargetKind {
    pub fn as_str(self) -> &'static str {
        match self {
            FollowTargetKind::Person => "person",
            FollowTargetKind::Agent => "agent",
            FollowTargetKind::Channel => "channel",
            FollowTargetKind::Thread => "thread",
        }
    }
    fn from_db(raw: &str) -> Result<Self, DomainError> {
        match raw {
            "person" => Ok(FollowTargetKind::Person),
            "agent" => Ok(FollowTargetKind::Agent),
            "channel" => Ok(FollowTargetKind::Channel),
            "thread" => Ok(FollowTargetKind::Thread),
            _ => Err(DomainError::StateCorrupt {
                reason: "chat follow has an unknown target kind",
            }),
        }
    }
}

/// A follow LWW state.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FollowState {
    Following,
    Unfollowed,
}

impl FollowState {
    fn as_str(self) -> &'static str {
        match self {
            FollowState::Following => "following",
            FollowState::Unfollowed => "unfollowed",
        }
    }
    fn from_db(raw: &str) -> Result<Self, DomainError> {
        match raw {
            "following" => Ok(FollowState::Following),
            "unfollowed" => Ok(FollowState::Unfollowed),
            _ => Err(DomainError::StateCorrupt {
                reason: "chat follow has an unknown state",
            }),
        }
    }
}

/// A durable follow row.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatFollow {
    pub owner_user_id: String,
    pub target_kind: FollowTargetKind,
    pub target_id: String,
    pub state: FollowState,
    pub updated_at_ms: i64,
    pub origin_id: String,
    pub origin_seq: i64,
}

/// A decoded personal-feed cursor coordinate (`FeedCursorValue`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FeedCursorValue {
    pub created_at_ms: i64,
    pub message_id: String,
}

/// One fully hydrated personal-feed item.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatFeedItem {
    pub message: ChatMessage,
    pub thread: ChatThread,
    pub channel: Option<ChatChannel>,
    pub parent_message: Option<ChatMessage>,
    pub opening_message: Option<ChatMessage>,
    pub reactions: Vec<ChatReaction>,
    pub matched_by: Vec<FollowTargetKind>,
}

/// Opening-message projection used by a channel thread summary.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChannelOpeningMessage {
    pub author_actor_key: Option<String>,
    pub origin: Option<String>,
    pub message_id: String,
    pub author_kind: ChatActorKind,
    pub author_display_name: String,
    pub author_owner_display_name: Option<String>,
    pub author_user_id: Option<String>,
    pub created_at_ms: i64,
    /// Set when this computer's automation wrote the message.
    pub automation: Option<ChatMessageAutomation>,
    pub link_author: Option<ChatMessageLinkAuthor>,
    pub author_reported: Option<ChatReportedAgent>,
    /// The agent in Settings that wrote the message.
    pub author_agent_id: Option<String>,
    pub body_snippet: String,
    pub reactions: Vec<ChatReaction>,
    /// When the relay deleted the message.
    pub deleted_at_ms: Option<i64>,
}

/// The full aggregate consumed by desktop and MCP channel listings.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChannelThreadSummary {
    pub thread: ChatThread,
    pub message_count: i64,
    pub last_read_sequence: i64,
    pub unread_count: i64,
    pub open_decision_count: i64,
    pub opening_message: Option<ChannelOpeningMessage>,
    /// The thread's Work card. Absent when no agent reported work in it.
    pub work: Option<ThreadWork>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct FeedCandidate {
    message_id: String,
    thread_id: String,
    created_at_ms: i64,
}

/// The personal feed's receiver-private, monotonic read cursor.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatFeedReadState {
    pub workspace_id: String,
    pub owner_user_id: String,
    pub last_seen_created_at_ms: i64,
    pub last_seen_message_id: String,
    pub updated_at_ms: i64,
}

/// A page of personal-feed items, newest first, with a base64url keyset cursor.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatFeedPage {
    pub items: Vec<ChatFeedItem>,
    pub next_cursor: Option<String>,
    pub head_cursor: Option<String>,
    pub read_state: Option<ChatFeedReadState>,
}

/// A bookmark target kind.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BookmarkTargetKind {
    Message,
    Thread,
}

impl BookmarkTargetKind {
    fn as_str(self) -> &'static str {
        match self {
            BookmarkTargetKind::Message => "message",
            BookmarkTargetKind::Thread => "thread",
        }
    }
}

/// A bookmark projection mode.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BookmarkMode {
    Live,
    Snapshot,
}

impl BookmarkMode {
    fn as_str(self) -> &'static str {
        match self {
            BookmarkMode::Live => "live",
            BookmarkMode::Snapshot => "snapshot",
        }
    }
}

/// A durable bookmark row plus its outbox projection state.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatBookmark {
    pub bookmark_id: String,
    pub owner_user_id: String,
    pub target_kind: String,
    pub target_id: String,
    pub thread_id: String,
    pub message_id: Option<String>,
    pub mode: String,
    pub destination_path: String,
    pub state: String,
    pub generation: i64,
    pub projected_generation: i64,
    pub projection_state: String,
    pub projection_object_id: Option<String>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    pub last_projected_at_ms: Option<i64>,
    pub failure_reason: Option<String>,
}

/// The outcome of a bookmark projection transition (generation-CAS).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatBookmarkTransition {
    pub bookmark: ChatBookmark,
    pub applied: bool,
}

/// One pending-bookmark keyset row. The outbox timestamp is deliberately kept
/// beside (rather than inside) the public bookmark DTO because it is only the
/// first coordinate of the DOP1 continuation cursor.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingBookmarkRow {
    pub bookmark: ChatBookmark,
    pub outbox_updated_at_ms: i64,
}

/// A durable dispatch claim (ledger row + minted run record).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DispatchClaim {
    pub dispatch: DispatchRecord,
    pub run: AgentRunRecord,
    /// The chain depth the run's writes declare: one more than the deepest
    /// automation message among the triggers it covers, or 0 when only
    /// people's messages started it. Agent runs and automations share one
    /// counter, so a chain of them stops at the cap.
    pub chain_depth: u32,
}

/// A durable dispatch-ledger row.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DispatchRecord {
    pub workspace_id: String,
    pub trigger_message_id: String,
    /// The agent the trigger message wakes.
    pub agent_id: String,
    pub thread_id: String,
    pub state: String,
    pub run_id: Option<String>,
    pub failure_reason: Option<String>,
    pub attempt_count: i64,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

/// A durable agent-run row.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentRunRecord {
    pub workspace_id: String,
    pub run_id: String,
    /// The agent that runs.
    pub agent_id: String,
    pub thread_id: String,
    pub trigger_message_id: String,
    pub command: String,
    pub started_at_ms: i64,
    pub ended_at_ms: Option<i64>,
    pub exit_code: Option<i64>,
    pub failure_reason: Option<String>,
    pub log_path: Option<String>,
    pub failure_handled: bool,
}

/// A message-to-run link in the oracle's run-first ordering.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunRecordLink {
    pub message_id: String,
    pub run: AgentRunRecord,
}

/// Receiver-private dispatch pause state.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ThreadDispatchPause {
    pub workspace_id: String,
    pub thread_id: String,
    pub paused: bool,
    pub reason: Option<String>,
    pub updated_at_ms: i64,
}

/// One ended app-quit run eligible for desktop recovery.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DispatchRecovery {
    pub run: AgentRunRecord,
    pub attempt_count: i64,
}

/// Ascending keyset coordinate used by mention reads.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MentionCursor {
    pub created_at_ms: i64,
    pub message_id: String,
}

/// Inputs to [`LinkedChatStore::start_channel_thread`].
#[derive(Debug, Clone)]
pub struct StartChannelThread {
    pub workspace_id: String,
    pub channel_id: String,
    pub thread_id: String,
    pub message_id: String,
    pub title: Option<String>,
    pub lane: ChatThreadLane,
    /// Desktop's own thread in an agent DM, such as an automation's wake thread,
    /// stays its own post instead of joining the DM's conversation. People, the
    /// CLI and MCP never set it.
    pub own_thread: bool,
    pub author_kind: ChatActorKind,
    pub author_display_name: String,
    pub author_owner_display_name: Option<String>,
    pub author_user_id: Option<String>,
    pub origin: Option<String>,
    pub body: String,
    pub needs_decision: bool,
    /// A poll's choices. Implies `needs_decision`.
    pub options: Vec<String>,
    /// An explanation for each choice, in order, or empty.
    pub option_details: Vec<Option<String>>,
    pub attachments: Vec<LocalAttachmentInput>,
    /// Required for, and only for, an automation author.
    pub automation: Option<ChatMessageAutomation>,
    /// The agent in Settings writing. Only an agent author has one.
    pub author_agent_id: Option<String>,
    /// What the agent reported about itself. Only an agent author has one.
    pub author_reported: Option<ChatReportedAgent>,
    /// What the agent reports about its work. Only an agent author has one.
    pub work: Option<ChatWorkReport>,
    /// Every agent the message wakes, its DM's agent included. Only a
    /// person's message wakes agents, and the ids stay on this computer.
    pub wake_agent_ids: Vec<String>,
    pub now_ms: i64,
    /// Optional idempotency key. When set, an after-commit-before-ack retry with
    /// the same key + payload replays the recorded result exactly-once instead of
    /// hitting the message PK and failing a write that actually succeeded.
    pub request_id: Option<String>,
}

/// Inputs to [`LinkedChatStore::mark_thread_read`].
#[derive(Debug, Clone)]
pub struct MarkThreadRead {
    pub workspace_id: String,
    pub thread_id: String,
    pub up_to_sequence: i64,
    pub expected_revision: Option<i64>,
    /// The workspace owner, when the caller holds the owner's replication
    /// context. Only then does an account mark journal.
    pub replication_owner_user_id: Option<String>,
    pub now_ms: i64,
}

/// Inputs to [`LinkedChatStore::mark_account_thread_read`].
#[derive(Debug, Clone)]
pub struct MarkAccountThreadRead {
    pub workspace_id: String,
    pub thread_id: String,
    /// A message in the thread. The mark moves to its own coordinate.
    pub message_id: String,
    /// The workspace owner, when the caller holds the owner's replication
    /// context. Only then does the mark journal.
    pub replication_owner_user_id: Option<String>,
    pub now_ms: i64,
}

/// Inputs to [`LinkedChatStore::send_message`].
#[derive(Debug, Clone)]
pub struct SendMessage {
    pub workspace_id: String,
    pub thread_id: String,
    pub message_id: String,
    pub author_kind: ChatActorKind,
    pub author_display_name: String,
    pub author_owner_display_name: Option<String>,
    pub author_user_id: Option<String>,
    pub parent_message_id: Option<String>,
    pub origin: Option<String>,
    pub body: String,
    pub needs_decision: bool,
    /// A poll's choices. Implies `needs_decision`.
    pub options: Vec<String>,
    /// An explanation for each choice, in order, or empty.
    pub option_details: Vec<Option<String>>,
    pub attachments: Vec<LocalAttachmentInput>,
    /// Required for, and only for, an automation author.
    pub automation: Option<ChatMessageAutomation>,
    /// See [`StartChannelThread::author_agent_id`].
    pub author_agent_id: Option<String>,
    /// See [`StartChannelThread::author_reported`].
    pub author_reported: Option<ChatReportedAgent>,
    /// See [`StartChannelThread::work`].
    pub work: Option<ChatWorkReport>,
    /// See [`StartChannelThread::wake_agent_ids`].
    pub wake_agent_ids: Vec<String>,
    pub now_ms: i64,
    /// Optional idempotency key (see [`StartChannelThread::request_id`]).
    pub request_id: Option<String>,
}

/// Caller-supplied attachment target before normalization and deterministic id
/// derivation. Optional section coordinates are an all-or-none triplet.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalAttachmentInput {
    pub object_id: String,
    pub path_hint: Option<String>,
    pub heading_text: Option<String>,
    pub heading_anchor: Option<String>,
    pub heading_occurrence: Option<i64>,
}

/// Inputs to [`LinkedChatStore::set_reaction`].
#[derive(Debug, Clone)]
pub struct SetReaction {
    pub workspace_id: String,
    pub thread_id: String,
    pub message_id: String,
    pub emoji: String,
    pub author_id: String,
    pub replication_author_id: Option<String>,
    pub author_kind: ChatActorKind,
    /// See [`ChatReaction::author_agent_id`].
    pub author_agent_id: Option<String>,
    pub author_display_name: String,
    pub state: ChatReactionState,
    pub now_ms: i64,
    pub request_id: String,
}

/// Inputs to [`LinkedChatStore::resolve_decision`].
#[derive(Debug, Clone)]
pub struct ResolveDecision {
    pub workspace_id: String,
    pub thread_id: String,
    pub message_id: String,
    pub resolved_by_message_id: String,
    /// The choice, when the poll has choices. Must be one of them.
    pub chosen_option: Option<String>,
    pub now_ms: i64,
    pub request_id: String,
}

/// Inputs to file-linked [`LinkedChatStore::create_thread`].
#[derive(Debug, Clone)]
pub struct CreateFileThread {
    pub workspace_id: String,
    pub thread_id: String,
    /// Empty for an untitled thread.
    pub title: String,
    pub linked_object_id: String,
    pub linked_path_hint: Option<String>,
    pub now_ms: i64,
    pub request_id: String,
}

/// Inputs to [`LinkedChatStore::set_follow`].
#[derive(Debug, Clone)]
pub struct SetFollow {
    pub workspace_id: String,
    pub owner_user_id: String,
    pub replication_owner_user_id: Option<String>,
    pub target_kind: FollowTargetKind,
    pub target_id: String,
    pub state: FollowState,
    pub now_ms: i64,
}

/// Inputs to [`LinkedChatStore::save_bookmark`].
#[derive(Debug, Clone)]
pub struct SaveBookmark {
    pub workspace_id: String,
    pub owner_user_id: String,
    pub target_kind: BookmarkTargetKind,
    pub target_id: String,
    pub mode: BookmarkMode,
    pub destination_path: String,
    pub now_ms: i64,
}

/// A page of chat messages, oldest first, with a keyset probe cursor.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatMessagePage {
    pub messages: Vec<ChatMessage>,
    pub next_after_message_order: Option<i64>,
    /// Each listed message's open agent requests, by message id.
    pub agent_requests: HashMap<String, Vec<StreamAgentRequest>>,
}

fn nfc(value: &str) -> String {
    value.nfc().collect()
}

/// The bounded Unicode lookup slug. Durable rows key on channel_id.
pub fn channel_slug_for_name(name: &str) -> String {
    crate::names::name_slug(name, 200)
}

/// An agent id from a settings file: up to 64 lowercase letters, digits and
/// single dashes, starting with a letter and not ending with a dash. So the
/// slug of its chat keeps the id as it is.
pub fn is_agent_id(value: &str) -> bool {
    let mut chars = value.chars();
    value.len() <= 64
        && chars.next().is_some_and(|first| first.is_ascii_lowercase())
        && chars.all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '-')
        && !value.contains("--")
        && !value.ends_with('-')
}

/// The place in each thread that agents outside a run dohc dispatched share.
/// No agent id is empty, so their reads never move a dispatched agent's place.
const OUTSIDE_RUN_READER: &str = "";
/// At most this many accounts ask one agent you run.
pub const MAX_AGENT_REQUESTERS: usize = 64;

/// Which agent reads a workspace's requests.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AgentReader {
    /// The agent of a run dohc dispatched, which must still be running.
    Run { run_id: String },
    /// An agent that gave no name. It shares one place in each thread. Like
    /// an agent you run, only its person's posts ask it.
    Unnamed {
        requesters: Vec<String>,
        unattributed_counts: bool,
    },
    /// An agent you run on this computer. Only its person's posts ask it:
    /// a post by one of `requesters`, or a post with no account when
    /// `unattributed_counts` is set.
    Connected {
        agent_id: String,
        handle: String,
        requesters: Vec<String>,
        unattributed_counts: bool,
    },
}

impl AgentReader {
    /// Check a reader's id, handle, and accounts. The handle is stored as
    /// mentions store it.
    pub fn normalized(self) -> Result<Self, DomainError> {
        match self {
            AgentReader::Run { .. } => Ok(self),
            AgentReader::Unnamed {
                requesters,
                unattributed_counts,
            } => Ok(AgentReader::Unnamed {
                requesters: normalized_requesters(&requesters)?,
                unattributed_counts,
            }),
            AgentReader::Connected {
                agent_id,
                handle,
                requesters,
                unattributed_counts,
            } => {
                if !is_agent_id(&agent_id) {
                    return Err(DomainError::InvalidInput {
                        reason: "an agent you run is named by a valid id",
                    });
                }
                Ok(AgentReader::Connected {
                    agent_id,
                    handle: normalize_mention_handle(&handle)?,
                    requesters: normalized_requesters(&requesters)?,
                    unattributed_counts,
                })
            }
        }
    }

    /// The handle that asks this reader, and the accounts whose posts ask it.
    fn requester_rule(&self) -> Option<(&str, &[String], bool)> {
        match self {
            AgentReader::Run { .. } => None,
            AgentReader::Unnamed {
                requesters,
                unattributed_counts,
            } => Some(("agent", requesters, *unattributed_counts)),
            AgentReader::Connected {
                handle,
                requesters,
                unattributed_counts,
                ..
            } => Some((handle, requesters, *unattributed_counts)),
        }
    }
}

/// At most 64 accounts, each kept once.
fn normalized_requesters(requesters: &[String]) -> Result<Vec<String>, DomainError> {
    if requesters.len() > MAX_AGENT_REQUESTERS {
        return Err(DomainError::InvalidInput {
            reason: "an agent you run has too many requesters",
        });
    }
    let mut accounts = Vec::<String>::with_capacity(requesters.len());
    for requester in requesters {
        if let Some(account) = normalize_author_user_id(Some(requester))?
            && !accounts.contains(&account)
        {
            accounts.push(account);
        }
    }
    Ok(accounts)
}

/// The post in `alias` is its reader's person's, by one of the accounts in
/// the JSON array `accounts` or with no account when `counts` is 1, and came
/// from no CLI or app.
fn by_requester(alias: &str, accounts: &str, counts: &str) -> String {
    format!(
        "{alias}.author_kind = 'human' AND {alias}.origin IS NULL \
         AND ({alias}.author_user_id IN (SELECT value FROM json_each({accounts})) \
           OR ({alias}.author_user_id IS NULL AND {counts} = 1))"
    )
}

/// Whose place in a thread an agent read uses: the agent of the run, which must
/// still be running in this workspace, the agent you run, or the place unnamed
/// agents share. A caller names the run, never its agent.
fn agent_reader(
    conn: &Connection,
    workspace_id: &str,
    reader: &AgentReader,
) -> Result<String, DomainError> {
    let run_id = match reader {
        AgentReader::Run { run_id } => run_id,
        AgentReader::Unnamed { .. } => return Ok(OUTSIDE_RUN_READER.to_owned()),
        AgentReader::Connected { agent_id, .. } => return Ok(agent_id.clone()),
    };
    conn.query_row(
        "SELECT agent_id FROM agent_run_records \
         WHERE workspace_id = ?1 AND run_id = ?2 AND ended_at_ms IS NULL",
        params![workspace_id, run_id],
        |row| row.get(0),
    )
    .optional()
    .map_err(DomainError::sql_corrupt)?
    .ok_or_else(|| {
        DomainError::chat(
            "run-not-found",
            "No agent run with this id is running in this workspace.",
        )
    })
}

/// The query for one reader's unread requests. Every kind binds the
/// workspace, the reader's place, the `after` coordinate, the limit, and the
/// Group and thread filters as ?1 to ?8. Unnamed and connected readers add
/// their handle, their requesters as a JSON array, and whether a post with no
/// account counts.
///
/// Each candidate source skips what the reader has read and what comes before
/// `after`, so read history never enters the union.
fn agent_requests_sql(reader: &AgentReader, detail: bool) -> String {
    let (candidates, source, rule) = match reader {
        // The requests the run's agent was woken for.
        AgentReader::Run { .. } => (
            String::new(),
            "FROM chat_dispatch_ledger l \
             JOIN chat_messages m ON m.workspace_id = l.workspace_id \
               AND m.thread_id = l.thread_id AND m.message_id = l.trigger_message_id",
            "l.workspace_id = ?1 AND l.agent_id = ?2".to_owned(),
        ),
        // A plain @agent no agent was woken for, and a reply in a thread an
        // unnamed agent posted in, each by its person and not from the CLI or
        // an app. Agent chats belong to their agents.
        AgentReader::Unnamed { .. } => (
            format!(
                "WITH posted AS MATERIALIZED ( \
                   SELECT thread_id, MIN(message_order) AS first_order FROM chat_messages \
                   WHERE workspace_id = ?1 AND author_kind = 'agent' AND author_agent_id IS NULL \
                   GROUP BY thread_id \
                 ), candidates AS ( \
                   SELECT x.thread_id, x.message_id FROM chat_mentions x {read_x} \
                   WHERE x.workspace_id = ?1 AND x.handle = ?9 AND x.author_kind = 'human' \
                     AND {unread_x} \
                     AND NOT EXISTS (SELECT 1 FROM chat_dispatch_ledger l \
                       WHERE l.workspace_id = x.workspace_id \
                         AND l.trigger_message_id = x.message_id) \
                   UNION \
                   SELECT m.thread_id, m.message_id FROM posted p {read_p} \
                     CROSS JOIN chat_messages m \
                     ON m.workspace_id = ?1 AND m.thread_id = p.thread_id \
                       AND m.message_order > p.first_order AND {seek_m} \
                   WHERE m.author_kind = 'human' AND {unread_m} \
                   UNION \
                   SELECT late.thread_id, late.message_id FROM {late} \
                   WHERE {posted_before} \
                 )",
                read_x = read_place_join("x.thread_id"),
                unread_x = unread_or_late("x"),
                read_p = read_place_join("p.thread_id"),
                seek_m = seek_after("m"),
                unread_m = unread_after("m"),
                late = LATE_REQUESTS,
                posted_before = POSTED_BEFORE_LATE,
            ),
            "FROM candidates candidate CROSS JOIN chat_messages m \
               ON m.workspace_id = ?1 AND m.message_id = candidate.message_id \
                 AND m.thread_id = candidate.thread_id",
            format!(
                "{} AND c.kind IS NOT 'agent'",
                by_requester("m", "?10", "?11")
            ),
        ),
        // Its chat, a mention of its handle, and a reply in a thread it
        // posted in, each by its person and not from the CLI or an app.
        AgentReader::Connected { .. } => (
            format!(
                "WITH posted AS MATERIALIZED ( \
                   SELECT thread_id, MIN(message_order) AS first_order FROM chat_messages \
                   WHERE workspace_id = ?1 AND author_agent_id = ?2 \
                   GROUP BY thread_id \
                 ), candidates AS ( \
                   SELECT m.thread_id, m.message_id FROM chat_channels agent_chat \
                     JOIN chat_threads chat_thread \
                       ON chat_thread.workspace_id = agent_chat.workspace_id \
                       AND chat_thread.channel_id = agent_chat.channel_id \
                     {read_dm} \
                     CROSS JOIN chat_messages m ON m.workspace_id = chat_thread.workspace_id \
                       AND m.thread_id = chat_thread.thread_id AND {seek_m} \
                   WHERE agent_chat.workspace_id = ?1 AND agent_chat.agent_id = ?2 \
                     AND m.author_kind = 'human' AND {unread_m} \
                   UNION \
                   SELECT x.thread_id, x.message_id FROM chat_mentions x {read_x} \
                   WHERE x.workspace_id = ?1 AND x.handle = ?9 AND x.author_kind = 'human' \
                     AND {unread_x} \
                   UNION \
                   SELECT m.thread_id, m.message_id FROM posted p {read_p} \
                     CROSS JOIN chat_messages m \
                     ON m.workspace_id = ?1 AND m.thread_id = p.thread_id \
                       AND m.message_order > p.first_order AND {seek_m} \
                   WHERE m.author_kind = 'human' AND {unread_m} \
                   UNION \
                   SELECT late.thread_id, late.message_id FROM {late} \
                   WHERE {posted_before} OR EXISTS (SELECT 1 FROM chat_threads t \
                       JOIN chat_channels c ON c.workspace_id = t.workspace_id \
                         AND c.channel_id = t.channel_id \
                       WHERE t.workspace_id = ?1 AND t.thread_id = late.thread_id \
                         AND c.agent_id = ?2) \
                 )",
                read_dm = read_place_join("chat_thread.thread_id"),
                read_x = read_place_join("x.thread_id"),
                read_p = read_place_join("p.thread_id"),
                seek_m = seek_after("m"),
                unread_m = unread_after("m"),
                unread_x = unread_or_late("x"),
                late = LATE_REQUESTS,
                posted_before = POSTED_BEFORE_LATE,
            ),
            "FROM candidates candidate CROSS JOIN chat_messages m \
               ON m.workspace_id = ?1 AND m.message_id = candidate.message_id \
                 AND m.thread_id = candidate.thread_id",
            by_requester("m", "?10", "?11"),
        ),
    };
    let columns = if detail {
        "m.thread_id, m.message_id, m.author_kind, m.created_at_ms, m.author_display_name, \
         m.body, c.channel_id, c.kind, c.name, c.slug, c.purpose"
    } else {
        "m.thread_id, m.message_id, m.author_kind, m.created_at_ms"
    };
    format!(
        "{candidates} SELECT {columns} {source} \
         JOIN chat_threads t ON t.workspace_id = m.workspace_id AND t.thread_id = m.thread_id \
         LEFT JOIN chat_channels c ON c.workspace_id = t.workspace_id \
           AND c.channel_id = t.channel_id \
         LEFT JOIN chat_agent_read_state ars ON ars.workspace_id = m.workspace_id \
           AND ars.agent_id = ?2 AND ars.thread_id = m.thread_id \
         WHERE {rule} \
           AND (ars.thread_id IS NULL OR m.created_at_ms > ars.last_read_created_at_ms \
             OR (m.created_at_ms = ars.last_read_created_at_ms \
               AND m.message_id > ars.last_read_message_id) \
             OR {late_m}) \
           AND (?3 = 0 OR m.created_at_ms > ?4 \
             OR (m.created_at_ms = ?4 AND m.message_id > ?5)) \
           AND (?7 IS NULL OR t.channel_id = ?7) \
           AND (?8 IS NULL OR m.thread_id = ?8) \
         ORDER BY m.created_at_ms, m.message_id LIMIT ?6",
        late_m = late_for_agent("m")
    )
}

/// Joins the reader's read place for the thread in `thread` as `r`.
fn read_place_join(thread: &str) -> String {
    format!(
        "LEFT JOIN chat_agent_read_state r ON r.workspace_id = ?1 \
           AND r.agent_id = ?2 AND r.thread_id = {thread}"
    )
}

/// The reader's late messages, which its read places hide from the thread's
/// time index. They come from their own few rows, so read history stays
/// skipped.
const LATE_REQUESTS: &str = "chat_late_messages late \
     CROSS JOIN chat_messages m ON m.workspace_id = late.workspace_id \
       AND m.message_id = late.message_id \
       AND late.workspace_id = ?1 AND late.reader_kind = 'agent' AND late.reader_id = ?2";

/// The late message replies in a thread the reader posted in.
const POSTED_BEFORE_LATE: &str = "EXISTS (SELECT 1 FROM posted p \
     WHERE p.thread_id = late.thread_id AND m.message_order > p.first_order)";

/// A lower bound on `alias.created_at_ms` from the read place `r` and the
/// `after` coordinate, so the thread's time index can skip read history.
fn seek_after(alias: &str) -> String {
    format!(
        "{alias}.created_at_ms >= MAX(COALESCE(r.last_read_created_at_ms, {min}), \
           CASE WHEN ?3 = 0 THEN {min} ELSE ?4 END)",
        min = i64::MIN
    )
}

/// The row in `alias` comes after the read place `r` and after `after`.
fn unread_after(alias: &str) -> String {
    format!(
        "(r.thread_id IS NULL OR {alias}.created_at_ms > r.last_read_created_at_ms \
           OR ({alias}.created_at_ms = r.last_read_created_at_ms \
             AND {alias}.message_id > r.last_read_message_id)) \
         AND (?3 = 0 OR {alias}.created_at_ms > ?4 \
           OR ({alias}.created_at_ms = ?4 AND {alias}.message_id > ?5))"
    )
}

/// [`unread_after`], or the row arrived behind the read place unseen. The
/// query's own rule checks `after` again for both.
fn unread_or_late(alias: &str) -> String {
    format!(
        "(({unread}) OR {late})",
        unread = unread_after(alias),
        late = late_for_agent(alias)
    )
}

fn map_agent_request(
    row: &rusqlite::Row<'_>,
) -> rusqlite::Result<Result<ChatAgentRequest, DomainError>> {
    let thread_id: String = row.get(0)?;
    let message_id: String = row.get(1)?;
    let author_kind: String = row.get(2)?;
    let created_at_ms: i64 = row.get(3)?;
    Ok(
        ChatActorKind::from_db(&author_kind).map(|author_kind| ChatAgentRequest {
            thread_id,
            message_id,
            author_kind,
            created_at_ms,
        }),
    )
}

/// The wire id every computer gives one agent's chat.
pub fn agent_channel_wire_id(agent_id: &str) -> String {
    if agent_id == DEFAULT_AGENT_ID {
        AGENT_CHANNEL_WIRE_ID.to_owned()
    } else {
        format!("{AGENT_CHANNEL_WIRE_ID}_{agent_id}")
    }
}

/// The channel id every computer gives one agent's chat. A personal agent's
/// chat takes the id the relay gives it.
pub fn agent_channel_id(agent_id: &str) -> String {
    if agent_id.starts_with(PERSONAL_AGENT_ID_PREFIX) {
        format!("{PERSONAL_AGENT_CHANNEL_ID_PREFIX}{agent_id}")
    } else {
        format!("{AGENT_CHANNEL_ID_PREFIX}{agent_id}")
    }
}

/// The channel id every computer gives the chat a wire id names, if the wire
/// id names General or an agent's chat.
pub fn well_known_channel_id(wire_id: &str) -> Option<String> {
    if wire_id == GENERAL_CHANNEL_WIRE_ID {
        return Some(GENERAL_CHANNEL_ID.to_owned());
    }
    agent_id_for_channel_wire_id(wire_id).map(agent_channel_id)
}

/// Whether a channel id is one only General or an agent's chat may hold.
pub fn is_well_known_channel_id(channel_id: &str) -> bool {
    channel_id == GENERAL_CHANNEL_ID
        || channel_id.starts_with(AGENT_CHANNEL_ID_PREFIX)
        || channel_id.starts_with(PERSONAL_AGENT_CHANNEL_ID_PREFIX)
}

/// The agent whose chat a wire id names, if it names one.
pub fn agent_id_for_channel_wire_id(wire_id: &str) -> Option<&str> {
    let rest = wire_id.strip_prefix(AGENT_CHANNEL_WIRE_ID)?;
    if rest.is_empty() {
        return Some(DEFAULT_AGENT_ID);
    }
    rest.strip_prefix('_')
        .filter(|agent_id| is_agent_id(agent_id) && *agent_id != DEFAULT_AGENT_ID)
}

/// The slug of one agent's chat.
pub fn agent_channel_slug(agent_id: &str) -> String {
    if agent_id == DEFAULT_AGENT_ID {
        AGENT_CHANNEL_SLUG.to_owned()
    } else {
        format!("{AGENT_CHANNEL_SLUG}-{agent_id}")
    }
}

/// Whether a slug is one only an agent chat may have.
pub fn is_agent_channel_slug(slug: &str) -> bool {
    slug.strip_prefix(AGENT_CHANNEL_SLUG)
        .is_some_and(|rest| rest.is_empty() || rest.starts_with('-'))
}

/// The slug a chat takes when another holds the one it asked for: the
/// requested slug and a hash of it and the chat's identity. Its last part is
/// longer than an agent id, so no agent chat can have it.
pub fn channel_collision_slug(requested: &str, allocation_identity: &str, attempt: u64) -> String {
    let mut hasher = Sha256::new();
    hasher.update(requested.as_bytes());
    hasher.update([0]);
    hasher.update(allocation_identity.as_bytes());
    if attempt > 0 {
        hasher.update([0]);
        hasher.update(attempt.to_be_bytes());
    }
    let suffix = hex(&hasher.finalize());
    const MAX_COLLISION_BASE_BYTES: usize = 200 - 1 - 64;
    let bounded_requested = truncate_slug_base(requested, MAX_COLLISION_BASE_BYTES);
    let base = if bounded_requested.is_empty() {
        "channel"
    } else {
        &bounded_requested
    };
    let slug = format!("{base}-{suffix}");
    debug_assert!(is_replicated_channel_slug(&slug));
    slug
}

pub fn truncate_slug_base(value: &str, max_bytes: usize) -> String {
    crate::names::truncate_name(value, max_bytes)
        .trim_end_matches('-')
        .to_owned()
}

/// base32 lowercase (RFC 4648, no padding) of `bytes` (`base32LowercaseNoPadding`).
pub fn base32_lowercase_no_padding(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len().saturating_mul(8).div_ceil(5));
    let mut value: u32 = 0;
    let mut bits: u32 = 0;
    for &byte in bytes {
        value = (value << 8) | u32::from(byte);
        bits = bits.saturating_add(8);
        while bits >= 5 {
            let idx = ((value >> (bits - 5)) & 31) as usize;
            out.push(BASE32_LOWERCASE_ALPHABET[idx] as char);
            bits -= 5;
        }
    }
    if bits > 0 {
        let idx = ((value << (5 - bits)) & 31) as usize;
        out.push(BASE32_LOWERCASE_ALPHABET[idx] as char);
    }
    out
}

/// Stable bookmark identity: `bookmark_` plus lowercase unpadded base32 of the
/// first 16 SHA-256 bytes of `owner\0target-kind\0target-id`.
pub fn bookmark_id_for(
    owner_user_id: &str,
    target_kind: BookmarkTargetKind,
    target_id: &str,
) -> String {
    let mut hasher = Sha256::new();
    hasher.update(owner_user_id.as_bytes());
    hasher.update(b"\0");
    hasher.update(target_kind.as_str().as_bytes());
    hasher.update(b"\0");
    hasher.update(target_id.as_bytes());
    let digest = hasher.finalize();
    format!("bookmark_{}", base32_lowercase_no_padding(&digest[..16]))
}

pub fn has_projection_control_char(value: &str) -> bool {
    value
        .chars()
        .any(|c| (c as u32) <= 0x1f || (c as u32) == 0x7f)
}

/// Encode a personal-feed cursor: unpadded base64url of the JSON body
/// `[createdAtMs, messageId]` (`encodeFeedCursor`). Byte-parity with
/// the TS `Buffer.from(JSON.stringify([...]), "utf8").toString("base64url")`.
pub fn encode_feed_cursor(value: &FeedCursorValue) -> String {
    // serde_json serializes an i64 as an integer literal and a tuple as a JSON
    // array with no interior spaces, matching `JSON.stringify([n, "id"])`.
    let body = serde_json::to_string(&(value.created_at_ms, &value.message_id))
        .unwrap_or_else(|_| String::from("[]"));
    URL_SAFE_NO_PAD.encode(body.as_bytes())
}

/// Decode a personal-feed cursor, failing closed as `invalid-follow-target` on
/// any decode/shape violation (`decodeFeedCursor`). Accepts exactly
/// the strings the TS engine emits (unpadded url-safe base64 of the JSON body).
///
/// Deliberate divergence (Rust is stricter, fail-closed, on NON-engine-minted
/// cursors): (1) `createdAtMs` must be an
/// integral i64 here, whereas TS accepts any finite JS number (our feed only
/// ever emits integral coordinates, so a fractional/out-of-range value is never
/// a cursor this engine minted); (2) the message-id length cap counts Unicode
/// scalar values (`chars().count()`) rather than JS UTF-16 units, so an astral
/// string near the 256 boundary can be rejected on one engine and accepted on
/// the other. Engine-MINTED cursors round-trip byte-exact on both sides (pinned
/// by the differential); the divergence only tightens acceptance of adversarial
/// client input, which is the safe direction. The differential must treat this
/// as intended, not a bug.
pub fn decode_feed_cursor(cursor: &str) -> Result<FeedCursorValue, DomainError> {
    let invalid = || DomainError::chat("invalid-follow-target", "Feed cursor is invalid.");
    if cursor.is_empty() || cursor.len() > MAX_FEED_CURSOR_LEN {
        return Err(invalid());
    }
    let bytes = URL_SAFE_NO_PAD
        .decode(cursor.as_bytes())
        .map_err(|_| invalid())?;
    let text = String::from_utf8(bytes).map_err(|_| invalid())?;
    let parsed: serde_json::Value = serde_json::from_str(&text).map_err(|_| invalid())?;
    let arr = parsed.as_array().ok_or_else(invalid)?;
    if arr.len() != 2 {
        return Err(invalid());
    }
    // TS keeps createdAtMs as a finite JS number; our feed only ever emits
    // integral coordinates, so a non-integral / out-of-i64-range number is not a
    // cursor this engine minted — fail closed.
    let created_at_ms = arr
        .first()
        .and_then(serde_json::Value::as_i64)
        .ok_or_else(invalid)?;
    let message_id = arr
        .get(1)
        .and_then(serde_json::Value::as_str)
        .ok_or_else(invalid)?;
    if message_id.is_empty() || message_id.chars().count() > MAX_FEED_CURSOR_MESSAGE_ID_CHARS {
        return Err(invalid());
    }
    Ok(FeedCursorValue {
        created_at_ms,
        message_id: message_id.to_owned(),
    })
}

fn validate_chat_page_limit(limit: i64) -> Result<(), DomainError> {
    if !(1..=501).contains(&limit) {
        Err(DomainError::chat(
            "invalid-cursor",
            "Page limit is invalid.",
        ))
    } else {
        Ok(())
    }
}

fn chat_after(after: Option<(i64, String)>) -> (i64, i64, String) {
    match after {
        Some((timestamp, id)) => (1, timestamp, id),
        None => (0, 0, String::new()),
    }
}

fn non_empty(value: &str, code: &'static str, reason: &'static str) -> Result<(), DomainError> {
    if value.is_empty() {
        Err(DomainError::chat(code, reason))
    } else {
        Ok(())
    }
}

/// Message ids can become the second coordinate in an encoded personal-feed
/// cursor. Keep caller-supplied ids within the exact cap enforced by
/// [`decode_feed_cursor`], in addition to the empty/ASCII-control floor, so an
/// emitted page cursor is always accepted by the next page request.
fn validate_message_id(message_id: &str) -> Result<(), DomainError> {
    if message_id.is_empty()
        || has_projection_control_char(message_id)
        || message_id.chars().count() > MAX_FEED_CURSOR_MESSAGE_ID_CHARS
        || message_id.len() > MAX_FEED_CURSOR_MESSAGE_ID_BYTES
        || encode_feed_cursor(&FeedCursorValue {
            created_at_ms: i64::MIN,
            message_id: message_id.to_owned(),
        })
        .len()
            > MAX_FEED_CURSOR_LEN
    {
        Err(DomainError::InvalidInput {
            reason: "message id is invalid",
        })
    } else {
        Ok(())
    }
}

/// Caller-minted local ids are normalized before they become replicated ids,
/// then checked with `isBoundedReplicatedId`'s exact trim/control/UTF-16 rules.
fn is_bounded_replicated_chat_id(value: &str, max_utf16_units: usize) -> bool {
    !value.is_empty()
        && value.encode_utf16().count() <= max_utf16_units
        && value.trim_matches(is_js_trim_ws) == value
        && !has_projection_control_char(value)
}

pub fn is_replicated_channel_slug(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 200
        && nfc(value) == value
        && value == value.to_lowercase()
        && value.split('-').all(|part| {
            part.chars()
                .next()
                .is_some_and(crate::names::is_name_letter_or_number)
                && part.chars().all(|ch| {
                    crate::names::is_name_letter_or_number(ch) || crate::names::is_name_mark(ch)
                })
        })
}

/// Normalize a caller-minted id before it becomes a replicated chat identity.
pub fn normalize_replicated_chat_id(
    value: &str,
    reason: &'static str,
) -> Result<String, DomainError> {
    let normalized = value.trim_matches(is_js_trim_ws);
    if !is_bounded_replicated_chat_id(normalized, MAX_REPLICATED_CHAT_ID_UTF16_UNITS)
        || normalized.len() > MAX_REPLICATED_CHAT_ID_UTF8_BYTES
    {
        Err(DomainError::InvalidInput { reason })
    } else {
        Ok(normalized.to_owned())
    }
}

fn dispatch_corrupt() -> DomainError {
    DomainError::chat("state-corrupt", "Agent dispatch store is corrupt.")
}

fn persisted_nonnegative_safe(value: i64) -> bool {
    (0..=9_007_199_254_740_991).contains(&value)
}

fn persisted_safe_integer(value: i64) -> bool {
    (-9_007_199_254_740_991..=9_007_199_254_740_991).contains(&value)
}

/// Trim and validate an owner or target identity used by feed state.
pub fn normalize_feed_identity(value: &str, label: &str) -> Result<String, DomainError> {
    let normalized = value.trim_matches(is_js_trim_ws);
    if normalized.is_empty()
        || normalized.encode_utf16().count() > 256
        || has_projection_control_char(normalized)
    {
        let reason = match label {
            "Feed owner" => "Feed owner is invalid.",
            "Replication feed owner" => "Replication feed owner is invalid.",
            "Follow target" => "Follow target is invalid.",
            "Bookmark owner" => "Bookmark owner is invalid.",
            "Bookmark target" => "Bookmark target is invalid.",
            _ => "Feed identity is invalid.",
        };
        return Err(DomainError::chat("invalid-follow-target", reason));
    }
    Ok(normalized.to_owned())
}

fn normalize_bookmark_reason(
    reason: Option<&str>,
    required: bool,
) -> Result<Option<String>, DomainError> {
    let normalized = reason.map(|reason| reason.trim_matches(is_js_trim_ws));
    if normalized.is_some_and(|reason| reason.encode_utf16().count() > 2_000)
        || (required && normalized.is_none_or(str::is_empty))
    {
        return Err(DomainError::chat(
            "invalid-message-body",
            "Bookmark failure reason is invalid.",
        ));
    }
    Ok(normalized
        .filter(|reason| !reason.is_empty())
        .map(str::to_owned))
}

/// Stored title (`""` = untitled) + first message body -> display title. This
/// is shared with the runtime rebuild so write-time and repair header rows stay
/// byte-identical.
pub fn chat_thread_display_title(stored_title: &str, first_body: Option<&str>) -> String {
    if !stored_title.is_empty() {
        return stored_title.to_owned();
    }
    let Some(body) = first_body else {
        return UNTITLED_THREAD_FALLBACK_TITLE.to_owned();
    };
    let first_line_raw = body.split('\n').next().unwrap_or("");
    let mut collapsed = String::with_capacity(first_line_raw.len());
    let mut in_ws = false;
    for ch in first_line_raw.chars() {
        if ch.is_whitespace() {
            in_ws = true;
        } else {
            if in_ws && !collapsed.is_empty() {
                collapsed.push(' ');
            }
            in_ws = false;
            collapsed.push(ch);
        }
    }
    let first_line = collapsed.trim();
    if first_line.is_empty() {
        return UNTITLED_THREAD_FALLBACK_TITLE.to_owned();
    }
    if first_line.chars().count() <= THREAD_SNIPPET_TITLE_MAX_CHARS {
        return first_line.to_owned();
    }
    let mut cut = first_line
        .char_indices()
        .nth(THREAD_SNIPPET_TITLE_MAX_CHARS.saturating_sub(1))
        .map_or(first_line.len(), |(at, _)| at);
    // A work link, `@[work:` + 43 base64url characters + `]`, is kept whole or
    // dropped, so a title never shows half of one.
    let bytes = first_line.as_bytes();
    for (start, _) in first_line.match_indices("@[work:") {
        if start >= cut {
            break;
        }
        let is_link = bytes.get(start + 50) == Some(&b']')
            && bytes[start + 7..start + 50]
                .iter()
                .all(|byte| byte.is_ascii_alphanumeric() || *byte == b'-' || *byte == b'_');
        if is_link && cut < start + 51 {
            cut = start;
            break;
        }
    }
    format!("{}\u{2026}", first_line[..cut].trim_end())
}

fn opening_message_body_snippet(body: &str) -> String {
    if body.encode_utf16().count() <= OPENING_MESSAGE_BODY_SNIPPET_UTF16_UNITS {
        return body.to_owned();
    }
    let mut units = 0usize;
    let mut end = 0usize;
    for (offset, ch) in body.char_indices() {
        let width = ch.len_utf16();
        if units + width >= OPENING_MESSAGE_BODY_SNIPPET_UTF16_UNITS {
            break;
        }
        units += width;
        end = offset + ch.len_utf8();
    }
    let prefix = body[..end].trim_end_matches(is_js_trim_ws);
    format!("{prefix}\u{2026}")
}

/// Indexed message text (`chatIndexText`): author, the author's kind for an
/// agent, automation or link holder, body. `author_kind` is the stored kind.
pub fn chat_message_search_text(display_name: &str, author_kind: &str, body: &str) -> String {
    let mut parts: Vec<String> = Vec::with_capacity(3);
    if !display_name.is_empty() {
        parts.push(display_name.to_owned());
        match author_kind {
            "agent" | "automation" => parts.push(format!("{display_name} ({author_kind})")),
            "link" => parts.push(format!("{display_name} (link holder)")),
            _ => {}
        }
    }
    if !body.is_empty() {
        parts.push(body.to_owned());
    }
    parts.join("\n")
}

// Look up every matching rowid in the content index, but delete through
// FTS5 so it removes the corresponding search terms too.
const DELETE_CHAT_SEARCH_ROW: &str = "DELETE FROM engine_search_chat_messages_fts \
    WHERE rowid IN (SELECT id FROM engine_search_chat_messages_fts_content \
        WHERE c0 = ?1 AND c1 = ?2 AND c2 = ?3)";

/// Delete a message or thread header inside the caller's transaction.
pub fn delete_chat_search_index_row(
    conn: &Connection,
    workspace_id: &str,
    thread_id: &str,
    message_id: &str,
) -> rusqlite::Result<()> {
    conn.prepare_cached(DELETE_CHAT_SEARCH_ROW)?
        .execute([workspace_id, thread_id, message_id])?;
    Ok(())
}

/// Insert (workspace, thread, message, text) once the key holds no row.
pub fn prepare_chat_search_insert(
    conn: &Connection,
) -> rusqlite::Result<rusqlite::CachedStatement<'_>> {
    conn.prepare_cached(
        "INSERT INTO engine_search_chat_messages_fts \
         (workspace_id, thread_id, message_id, text) VALUES (?1, ?2, ?3, ?4)",
    )
}

/// Replace a message or thread header inside the caller's transaction.
pub fn upsert_chat_search_index_row(
    conn: &Connection,
    workspace_id: &str,
    thread_id: &str,
    message_id: &str,
    text: &str,
) -> rusqlite::Result<()> {
    delete_chat_search_index_row(conn, workspace_id, thread_id, message_id)?;
    prepare_chat_search_insert(conn)?.execute([workspace_id, thread_id, message_id, text])?;
    Ok(())
}

/// Maintain the message row and an untitled thread's derived header for a
/// message, local or replicated, inserted in the current transaction.
pub fn index_replicated_chat_message_search_rows(
    conn: &Connection,
    workspace_id: &str,
    thread_id: &str,
    message_id: &str,
    author_display_name: &str,
    author_kind: &str,
    body: &str,
) -> Result<(), DomainError> {
    let (stored_title, first_message_id): (String, Option<String>) = conn
        .query_row(
            "SELECT title, (SELECT message_id FROM chat_messages \
               WHERE workspace_id=?1 AND thread_id=?2 \
               ORDER BY created_at_ms,message_id LIMIT 1) \
             FROM chat_threads WHERE workspace_id=?1 AND thread_id=?2",
            params![workspace_id, thread_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .map_err(DomainError::sql_corrupt)?;
    if stored_title.is_empty() && first_message_id.as_deref() == Some(message_id) {
        let display_title = chat_thread_display_title("", Some(body));
        upsert_chat_search_index_row(
            conn,
            workspace_id,
            thread_id,
            CHAT_THREAD_HEADER_MESSAGE_ID,
            &display_title,
        )
        .map_err(DomainError::sql_persist)?;
    }
    let message_search_text = chat_message_search_text(author_display_name, author_kind, body);
    upsert_chat_search_index_row(
        conn,
        workspace_id,
        thread_id,
        message_id,
        &message_search_text,
    )
    .map_err(DomainError::sql_persist)
}

/// `normalizeChannelName`: NFC then trim, 1..=80 chars, no control chars.
/// NFC-normalize and validate a channel display name.
pub fn normalize_channel_name(name: &str) -> Result<String, DomainError> {
    let normalized = nfc(name);
    let normalized = normalized.trim_matches(is_js_trim_ws).to_owned();
    let count = normalized.encode_utf16().count();
    if normalized.is_empty()
        || count > MAX_CHANNEL_NAME_CHARS
        || has_projection_control_char(&normalized)
    {
        return Err(DomainError::chat(
            "invalid-channel-name",
            "Channel name must be 1-80 characters without control characters.",
        ));
    }
    Ok(normalized)
}

/// `normalizeOptionalThreadTitle`: absent/blank -> "" (untitled); else validated.
fn normalize_optional_thread_title(title: Option<&str>) -> Result<String, DomainError> {
    match title {
        None => Ok(String::new()),
        Some(t) if t.trim_matches(is_js_trim_ws).is_empty() => Ok(String::new()),
        Some(t) => {
            let normalized = t.trim_matches(is_js_trim_ws).to_owned();
            if normalized.encode_utf16().count() > MAX_THREAD_TITLE_CHARS {
                return Err(DomainError::chat(
                    "invalid-thread-title",
                    "Thread title is required.",
                ));
            }
            Ok(normalized)
        }
    }
}

fn normalize_attachment_object_id(object_id: &str) -> Result<String, DomainError> {
    let normalized = object_id.trim_matches(is_js_trim_ws);
    if !is_bounded_replicated_chat_id(normalized, MAX_ATTACHMENT_OBJECT_ID_UTF16_UNITS) {
        return Err(DomainError::chat(
            "invalid-path",
            "Linked file object id is invalid.",
        ));
    }
    Ok(normalized.to_owned())
}

fn normalize_attachment_path_hint(path: &str) -> Result<String, DomainError> {
    crate::validate_addressable_plaintext_path(path)
        .map_err(|_| DomainError::chat("invalid-path", "Linked file path is invalid."))
}

fn normalize_attachment_heading(
    value: &str,
    label: &'static str,
    max_utf16_units: usize,
) -> Result<String, DomainError> {
    let normalized = nfc(value);
    let normalized = normalized.trim_matches(is_js_trim_ws);
    if normalized.is_empty()
        || normalized.encode_utf16().count() > max_utf16_units
        || has_projection_control_char(normalized)
    {
        return Err(DomainError::chat("invalid-path", label));
    }
    Ok(normalized.to_owned())
}

fn normalize_attachments(
    attachments: &[LocalAttachmentInput],
) -> Result<Vec<LocalAttachmentInput>, DomainError> {
    let mut normalized = Vec::with_capacity(attachments.len());
    let mut seen = HashSet::new();
    for attachment in attachments {
        let object_id = normalize_attachment_object_id(&attachment.object_id)?;
        let path_hint = attachment
            .path_hint
            .as_deref()
            .map(normalize_attachment_path_hint)
            .transpose()?;
        let has_heading = attachment.heading_text.is_some()
            || attachment.heading_anchor.is_some()
            || attachment.heading_occurrence.is_some();
        if has_heading
            && (attachment.heading_text.is_none()
                || attachment.heading_anchor.is_none()
                || attachment.heading_occurrence.is_none())
        {
            return Err(DomainError::chat(
                "invalid-path",
                "A section mention requires heading text, anchor, and occurrence.",
            ));
        }
        let heading_text = attachment
            .heading_text
            .as_deref()
            .map(|value| {
                normalize_attachment_heading(
                    value,
                    "Heading text is invalid.",
                    MAX_ATTACHMENT_HEADING_TEXT_UTF16_UNITS,
                )
            })
            .transpose()?;
        let heading_anchor = attachment
            .heading_anchor
            .as_deref()
            .map(|value| {
                normalize_attachment_heading(
                    value,
                    "Heading anchor is invalid.",
                    MAX_ATTACHMENT_HEADING_ANCHOR_UTF16_UNITS,
                )
            })
            .transpose()?;
        let heading_occurrence = attachment.heading_occurrence;
        if heading_occurrence.is_some_and(|value| !persisted_nonnegative_safe(value)) {
            return Err(DomainError::chat(
                "invalid-path",
                "Heading occurrence is invalid.",
            ));
        }
        let target = (
            object_id.clone(),
            heading_anchor.clone(),
            heading_occurrence,
        );
        if !seen.insert(target) {
            continue;
        }
        normalized.push(LocalAttachmentInput {
            object_id,
            path_hint,
            heading_text,
            heading_anchor,
            heading_occurrence,
        });
    }
    Ok(normalized)
}

/// Deterministic attachment identity, byte-for-byte with `attachmentIdFor`.
pub fn attachment_id_for(
    message_id: &str,
    object_id: &str,
    heading_anchor: Option<&str>,
    heading_occurrence: Option<i64>,
) -> String {
    let mut hasher = Sha256::new();
    if heading_anchor.is_none() && heading_occurrence.is_none() {
        hasher.update(message_id.as_bytes());
        hasher.update(b"file");
        hasher.update(object_id.as_bytes());
    } else {
        hasher.update(message_id.as_bytes());
        hasher.update(b"\0file\0");
        hasher.update(object_id.as_bytes());
        hasher.update(b"\0");
        hasher.update(heading_anchor.unwrap_or_default().as_bytes());
        hasher.update(b"\0");
        if let Some(occurrence) = heading_occurrence {
            hasher.update(occurrence.to_string().as_bytes());
        }
    }
    hex(&hasher.finalize())
}

fn attachment_fingerprint_bytes(attachments: &[LocalAttachmentInput]) -> Vec<u8> {
    fn frame(out: &mut Vec<u8>, value: Option<&str>) {
        match value {
            Some(value) => {
                out.push(1);
                out.extend_from_slice(&(value.len() as u64).to_be_bytes());
                out.extend_from_slice(value.as_bytes());
            }
            None => out.push(0),
        }
    }
    let mut out = Vec::new();
    out.extend_from_slice(&(attachments.len() as u64).to_be_bytes());
    for attachment in attachments {
        frame(&mut out, Some(&attachment.object_id));
        frame(&mut out, attachment.path_hint.as_deref());
        frame(&mut out, attachment.heading_text.as_deref());
        frame(&mut out, attachment.heading_anchor.as_deref());
        frame(
            &mut out,
            attachment
                .heading_occurrence
                .as_ref()
                .map(|value| value.to_string())
                .as_deref(),
        );
    }
    out
}

/// A chat sender display name as [`crate::names::shown_name`] shows it,
/// trimmed, 1..=200 UTF-16 units.
pub fn normalize_display_name(display_name: &str) -> Result<String, DomainError> {
    let invalid = || DomainError::chat("invalid-sender", "Chat sender display name is required.");
    let shown = crate::names::shown_name(display_name).ok_or_else(invalid)?;
    let normalized = shown.trim_matches(is_js_trim_ws);
    if normalized.encode_utf16().count() > MAX_DISPLAY_NAME_CHARS {
        return Err(invalid());
    }
    Ok(normalized.to_owned())
}

/// A name as a request hash takes it: trimmed only, as before names dropped
/// hidden characters, so a request recorded then still matches its retry.
pub(crate) fn requested_name(name: &str) -> &str {
    name.trim_matches(is_js_trim_ws)
}

/// The person an agent or automation message acts for. A human message
/// carries none.
pub fn normalize_agent_owner_name(
    names_owner: bool,
    value: Option<&str>,
) -> Result<Option<String>, DomainError> {
    match value {
        None => Ok(None),
        Some(value) if names_owner => normalize_display_name(value).map(Some),
        Some(_) => Err(DomainError::InvalidInput {
            reason: "only agent and automation messages carry an owner display name",
        }),
    }
}

/// Only the relay writes a link message, so no write on this computer is one.
fn refuse_local_link_author(author_kind: ChatActorKind) -> Result<(), DomainError> {
    if author_kind == ChatActorKind::Link {
        return Err(DomainError::InvalidInput {
            reason: "only the relay writes a link message",
        });
    }
    Ok(())
}

/// Check a local message's agents: an agent author may name the agent that
/// writes in its run, and a person's message may wake the author's agents,
/// each once.
fn normalize_message_agents(
    author_kind: ChatActorKind,
    author_agent_id: Option<&str>,
    wake_agent_ids: &[String],
) -> Result<(Option<String>, Vec<String>), DomainError> {
    if let Some(agent_id) = author_agent_id
        && (author_kind != ChatActorKind::Agent || !is_agent_id(agent_id))
    {
        return Err(DomainError::InvalidInput {
            reason: "only an agent message names its agent, by a valid id",
        });
    }
    let mut wake = Vec::<String>::new();
    for agent_id in wake_agent_ids {
        if author_kind != ChatActorKind::Human || !is_agent_id(agent_id) {
            return Err(DomainError::InvalidInput {
                reason: "only a person's message wakes agents, by valid ids",
            });
        }
        if !wake.contains(agent_id) {
            wake.push(agent_id.clone());
        }
    }
    if wake.len() > MAX_WAKE_AGENTS {
        return Err(DomainError::InvalidInput {
            reason: "a message wakes too many agents",
        });
    }
    Ok((author_agent_id.map(str::to_owned), wake))
}

/// The longest reported product, version, or model, in UTF-16 code units,
/// as JavaScript and the wire count it.
pub const MAX_REPORTED_AGENT_CHARS: usize = 64;

/// Check what an agent reported about itself. Only an agent message carries
/// it. Each part is printable text with no surrounding space, a version
/// belongs to a product, and a report with no parts is no report.
pub fn normalize_reported_agent(
    is_agent: bool,
    reported: Option<&ChatReportedAgent>,
) -> Result<Option<ChatReportedAgent>, DomainError> {
    let Some(reported) = reported else {
        return Ok(None);
    };
    let invalid = |reason| Err(DomainError::InvalidInput { reason });
    if reported.product.is_none() && reported.version.is_none() && reported.model.is_none() {
        return Ok(None);
    }
    if !is_agent {
        return invalid("only an agent message carries what it reported");
    }
    if reported.version.is_some() && reported.product.is_none() {
        return invalid("a reported version needs its product");
    }
    let part_is_valid = |part: &Option<String>| {
        part.as_deref().is_none_or(|part| {
            !part.is_empty()
                && part.encode_utf16().count() <= MAX_REPORTED_AGENT_CHARS
                && part.trim_matches(is_js_trim_ws) == part
                && !part.chars().any(char::is_control)
        })
    };
    if !part_is_valid(&reported.product)
        || !part_is_valid(&reported.version)
        || !part_is_valid(&reported.model)
    {
        return invalid("a reported product, version, or model is invalid");
    }
    Ok(Some(reported.clone()))
}

fn reported_agent_json(reported: Option<&ChatReportedAgent>) -> Option<String> {
    reported.map(|reported| serde_json::to_string(reported).expect("a reported agent serializes"))
}

fn parse_reported_agent(json: Option<String>) -> Result<Option<ChatReportedAgent>, DomainError> {
    json.map(|json| {
        serde_json::from_str(&json).map_err(|_| DomainError::StateCorrupt {
            reason: "chat message reported agent is corrupt",
        })
    })
    .transpose()
}

/// The longest link in a work report, in characters.
pub const MAX_WORK_URL_CHARS: usize = 2048;

/// Check what an agent reported about its work. Only an agent message
/// carries it. The link is a web address: `http://` or `https://` followed by
/// printable ASCII with no space, so no character can draw it as another
/// address. Other characters go in percent-encoded or as punycode.
pub fn normalize_work_report(
    is_agent: bool,
    work: Option<&ChatWorkReport>,
) -> Result<Option<ChatWorkReport>, DomainError> {
    let Some(work) = work else {
        return Ok(None);
    };
    let invalid = |reason| Err(DomainError::InvalidInput { reason });
    if !is_agent {
        return invalid("only an agent message reports work");
    }
    let url_is_valid = work.url.as_deref().is_none_or(|url| {
        let rest = url
            .strip_prefix("https://")
            .or_else(|| url.strip_prefix("http://"));
        rest.is_some_and(|rest| !rest.is_empty())
            && url.len() <= MAX_WORK_URL_CHARS
            && url.bytes().all(|byte| byte.is_ascii_graphic())
    });
    if !url_is_valid {
        return invalid("a work report's link is invalid");
    }
    Ok(Some(work.clone()))
}

pub fn work_report_json(work: Option<&ChatWorkReport>) -> Option<String> {
    work.map(|work| serde_json::to_string(work).expect("a work report serializes"))
}

/// A stored report is checked again on read, so a row the checks did not
/// write never reaches a reader.
fn parse_work_report(json: Option<String>) -> Result<Option<ChatWorkReport>, DomainError> {
    let corrupt = || DomainError::StateCorrupt {
        reason: "chat message work report is corrupt",
    };
    let Some(json) = json else {
        return Ok(None);
    };
    let work: ChatWorkReport = serde_json::from_str(&json).map_err(|_| corrupt())?;
    normalize_work_report(true, Some(&work)).map_err(|_| corrupt())
}

/// An automation message must name its Collection automation and chain
/// depth, and no other message may. The id is `collection:<collection id>#<id>`, and
/// the depth is bounded like a record change's declared depth.
fn normalize_message_automation(
    author_kind: ChatActorKind,
    automation: Option<&ChatMessageAutomation>,
) -> Result<Option<ChatMessageAutomation>, DomainError> {
    let automation = match (author_kind, automation) {
        (ChatActorKind::Automation, Some(automation)) => automation,
        (ChatActorKind::Automation, None) => {
            return Err(DomainError::InvalidInput {
                reason: "an automation message must name its automation",
            });
        }
        (_, Some(_)) => {
            return Err(DomainError::InvalidInput {
                reason: "only an automation message names an automation",
            });
        }
        (_, None) => return Ok(None),
    };
    if !crate::automations::is_collection_automation_id(&automation.automation_id) {
        return Err(DomainError::InvalidInput {
            reason: "automation id must be collection:<collection id>#<id>",
        });
    }
    if automation.chain_depth == 0
        || automation.chain_depth > crate::collections::MAX_CHANGE_ATTRIBUTION_DEPTH
    {
        return Err(DomainError::InvalidInput {
            reason: "automation chain depth is invalid",
        });
    }
    Ok(Some(automation.clone()))
}

/// Trim and validate an optional opaque relay author identity.
pub fn normalize_author_user_id(value: Option<&str>) -> Result<Option<String>, DomainError> {
    match value {
        None => Ok(None),
        Some(v) => {
            let normalized = v.trim_matches(is_js_trim_ws);
            if normalized.is_empty() || normalized.encode_utf16().count() > MAX_AUTHOR_USER_ID_CHARS
            {
                return Err(DomainError::chat(
                    "invalid-sender",
                    "Chat author user id is invalid.",
                ));
            }
            Ok(Some(normalized.to_owned()))
        }
    }
}

/// The origin that wrote a replicated op. A named recipient stores a shared
/// op under `shared:<shareId>:<source>`; share ids contain no `:`.
pub fn replicated_source_origin(origin_id: &str) -> &str {
    origin_id
        .strip_prefix("shared:")
        .and_then(|rest| rest.split_once(':'))
        .map_or(origin_id, |(_, source)| source)
}

/// What the relay vouches for in a replicated message.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReplicatedMessageAuthor {
    /// Nothing: a computer wrote it.
    Device,
    /// A link holder, or an agent that signed in with the link.
    Link(ChatMessageLinkAuthor),
    /// A personal agent, through the connection it signed in with.
    PersonalAgent {
        agent_id: String,
        connection_id: String,
    },
}

/// A replicated message's relay provenance.
///
/// A link message names its grant and link principal, carries no account,
/// owner, origin or chain depth, stays within the link body cap, uses the link
/// message id prefix, and comes from its link principal's relay origin, as the
/// relay writes it. An agent's link message also names its agent connection.
///
/// A personal agent's message comes from that agent's relay origin. It is an
/// agent message by that agent for an account, names the agent's connection,
/// carries no link, origin, chain depth, reported agent or work report, stays
/// within the link body cap, and uses the personal message id prefix. It may
/// carry the person's display name, which the relay writes; no client writes
/// to a personal agent's origin. The relay checks that the account owns the
/// workspace or is an active member of it.
///
/// `owner_name` says the message names an owner. `other_account_fields` says
/// it carries an origin, chain depth, reported agent or work report.
///
/// No other message names a link, an agent connection or a personal agent, or
/// uses either prefix. Ids must already be in their stored form.
#[allow(clippy::too_many_arguments)]
pub fn validate_replicated_link_author(
    origin_id: &str,
    message_id: &str,
    author_kind: &str,
    grant_id: Option<&str>,
    principal_id: Option<&str>,
    agent_connection_id: Option<&str>,
    author_user_id: Option<&str>,
    author_agent_id: Option<&str>,
    owner_name: bool,
    other_account_fields: bool,
    body: &str,
) -> Result<ReplicatedMessageAuthor, DomainError> {
    let invalid = || DomainError::InvalidInput {
        reason: "chat message link author is invalid",
    };
    let source = replicated_source_origin(origin_id);
    let id = |value: &str| {
        !value.is_empty()
            && value.encode_utf16().count() <= MAX_AUTHOR_USER_ID_CHARS
            && value.trim_matches(is_js_trim_ws) == value
            && !has_projection_control_char(value)
    };
    let personal_origin = source.strip_prefix(PERSONAL_AGENT_ORIGIN_PREFIX);
    let personal_author =
        author_agent_id.is_some_and(|agent_id| agent_id.starts_with(PERSONAL_AGENT_ID_PREFIX));
    let reserved_id = message_id.starts_with(LINK_MESSAGE_ID_PREFIX)
        || message_id.starts_with(PERSONAL_MESSAGE_ID_PREFIX);
    let link = author_kind == ChatActorKind::Link.as_str();
    match (grant_id, principal_id, agent_connection_id, personal_origin) {
        (None, None, None, None) if !link && !personal_author && !reserved_id => {
            Ok(ReplicatedMessageAuthor::Device)
        }
        (None, None, Some(connection_id), Some(agent_id))
            if author_kind == ChatActorKind::Agent.as_str()
                && id(connection_id)
                && agent_id.starts_with(PERSONAL_AGENT_ID_PREFIX)
                && author_agent_id == Some(agent_id)
                && author_user_id.is_some()
                && !other_account_fields
                && body.len() <= MAX_LINK_MESSAGE_BODY_BYTES
                && message_id.starts_with(PERSONAL_MESSAGE_ID_PREFIX) =>
        {
            Ok(ReplicatedMessageAuthor::PersonalAgent {
                agent_id: agent_id.to_owned(),
                connection_id: connection_id.to_owned(),
            })
        }
        (Some(grant_id), Some(principal_id), connection_id, None)
            if link
                && id(grant_id)
                && id(principal_id)
                && connection_id.is_none_or(id)
                && author_user_id.is_none()
                && author_agent_id.is_none()
                && !owner_name
                && !other_account_fields
                && body.len() <= MAX_LINK_MESSAGE_BODY_BYTES
                && message_id.starts_with(LINK_MESSAGE_ID_PREFIX)
                && source.strip_prefix(LINK_ORIGIN_PREFIX) == Some(principal_id) =>
        {
            Ok(ReplicatedMessageAuthor::Link(ChatMessageLinkAuthor {
                grant_id: grant_id.to_owned(),
                principal_id: principal_id.to_owned(),
                agent_connection_id: connection_id.map(str::to_owned),
            }))
        }
        _ => Err(invalid()),
    }
}

/// A thread's chat, that chat's kind and agent, and whether the chat is still
/// a placeholder.
type ThreadPlace = (Option<String>, Option<String>, Option<String>, bool);

/// Whether a personal agent's post may land in this thread: in a Group, in
/// the agent's own chat, or on a file. The relay posts in all three.
/// Never in a person's DM or another agent's chat. None while the thread, or
/// the create of its chat, hasn't arrived.
pub fn personal_agent_may_post_in(
    conn: &Connection,
    workspace_id: &str,
    thread_id: &str,
    agent_id: &str,
) -> rusqlite::Result<Option<bool>> {
    let place: Option<ThreadPlace> = conn
        .query_row(
            "SELECT t.channel_id, c.kind, c.agent_id, EXISTS( \
               SELECT 1 FROM chat_channel_placeholders p \
               WHERE p.workspace_id = t.workspace_id AND p.channel_id = t.channel_id) \
             FROM chat_threads t \
             LEFT JOIN chat_channels c \
               ON c.workspace_id = t.workspace_id AND c.channel_id = t.channel_id \
             WHERE t.workspace_id = ?1 AND t.thread_id = ?2",
            params![workspace_id, thread_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()?;
    Ok(match place {
        None | Some((Some(_), _, _, true)) => None,
        Some((None, _, _, _)) => Some(true),
        Some((Some(_), Some(kind), channel_agent, false)) => Some(
            kind == ChatChannelKind::Channel.as_str()
                || (kind == ChatChannelKind::Agent.as_str()
                    && channel_agent.as_deref() == Some(agent_id)),
        ),
        Some((Some(_), None, _, false)) => Some(false),
    })
}

/// `normalizeBody`: CRLF/CR -> LF, trimEnd, non-empty, <= 64 KiB UTF-8.
/// Normalize line endings, trim the end, and enforce the chat body byte cap.
pub fn normalize_body(body: &str) -> Result<String, DomainError> {
    let lf = body.replace("\r\n", "\n").replace('\r', "\n");
    let normalized = lf.trim_end_matches(is_js_trim_ws).to_owned();
    if normalized.is_empty() || normalized.len() > MAX_MESSAGE_BODY_BYTES {
        return Err(DomainError::chat(
            "invalid-message-body",
            "Message body is required.",
        ));
    }
    Ok(normalized)
}

/// The ECMAScript `String.prototype.trimEnd` whitespace set (WhiteSpace +
/// LineTerminator), so a normalized body is byte-identical to the TS
/// `normalizeBody`. It differs from Rust's `char::is_whitespace` (Unicode
/// `White_Space`) at exactly two code points: JS trims U+FEFF (ZWNBSP) which is
/// not `White_Space`, and JS does not trim U+0085 (NEL) which IS `White_Space`.
pub fn is_js_trim_ws(c: char) -> bool {
    c == '\u{FEFF}' || (c.is_whitespace() && c != '\u{0085}')
}

/// `normalizeMessageOrigin`: absent -> None; only "cli" and "app" are accepted.
fn normalize_origin(origin: Option<&str>) -> Result<Option<String>, DomainError> {
    match origin {
        None => Ok(None),
        Some(origin @ ("cli" | "app")) => Ok(Some(origin.to_owned())),
        Some(_) => Err(DomainError::chat(
            "invalid-message-body",
            "Message origin is invalid.",
        )),
    }
}

fn normalize_read_sequence(value: i64) -> Result<i64, DomainError> {
    if value < 0 {
        return Err(DomainError::chat(
            "invalid-read-cursor",
            "Read cursor sequence must be a non-negative integer.",
        ));
    }
    Ok(value)
}

fn is_js_whitespace(ch: char) -> bool {
    matches!(
        ch,
        '\u{0009}'
            ..='\u{000D}'
                | '\u{0020}'
                | '\u{00A0}'
                | '\u{1680}'
                | '\u{2000}'..='\u{200A}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202F}'
                | '\u{205F}'
                | '\u{3000}'
                | '\u{FEFF}'
    )
}

fn is_mention_alnum(ch: char) -> bool {
    crate::names::is_name_letter_or_number(ch)
}

fn is_mention_body(ch: char) -> bool {
    is_mention_alnum(ch) || crate::names::is_name_mark(ch) || matches!(ch, '.' | '_' | '-')
}

fn normalize_mention_candidate(candidate: &str) -> Option<String> {
    if !candidate.chars().next().is_some_and(is_mention_alnum)
        || !candidate.chars().all(is_mention_body)
    {
        return None;
    }
    let candidate = candidate.trim_end_matches(['.', '_', '-']);
    if candidate.is_empty() {
        return None;
    }
    let normalized: String = candidate
        .nfc()
        .collect::<String>()
        .to_lowercase()
        .nfc()
        .collect();
    if normalized.len() > 200 {
        return None;
    }
    Some(normalized)
}

fn range_contains(ranges: &[(usize, usize)], offset: usize) -> bool {
    ranges
        .iter()
        .any(|(start, end)| *start <= offset && offset < *end)
}

fn js_trim(value: &str) -> &str {
    value.trim_matches(is_js_whitespace)
}

/// The byte ranges of a body's file links, in order, read as
/// `extractChatFileReferenceTokens` in workspace-contracts reads them: `@[`,
/// a path with no `#`, then an optional `#` and a heading, neither blank, and
/// no `]` or line break before the closing `]`. An opener inside code, or a
/// link that holds another `@[`, is no link, and the scan goes on after its
/// `]`. The next `]` or line break, `#` and `@[` from each index come from
/// one backward pass.
fn file_link_ranges(body: &str, code: &[(usize, usize)]) -> Vec<(usize, usize)> {
    let mut links = Vec::new();
    if !body.contains("@[") {
        return links;
    }
    let bytes = body.as_bytes();
    let length = bytes.len();
    // From each index: the next `]` or line break, the next `#`, and the next `@[`.
    let mut stop_at = vec![length; length + 1];
    let mut hash_at = vec![length; length + 1];
    let mut opener_at = vec![length; length + 1];
    for at in (0..length).rev() {
        stop_at[at] = if matches!(bytes[at], b']' | b'\r' | b'\n') {
            at
        } else {
            stop_at[at + 1]
        };
        hash_at[at] = if bytes[at] == b'#' {
            at
        } else {
            hash_at[at + 1]
        };
        opener_at[at] = if bytes[at] == b'@' && bytes.get(at + 1) == Some(&b'[') {
            at
        } else {
            opener_at[at + 1]
        };
    }
    let mut start = opener_at[0];
    while start < length {
        let from = start + 2;
        let (stop, hash) = (stop_at[from], hash_at[from]);
        // The path runs to the first `#`, and a heading after it is not empty.
        let matched = stop < length
            && bytes[stop] == b']'
            && stop > from
            && hash > from
            && (hash >= stop || stop > hash + 1);
        if !matched {
            start = opener_at[start + 1];
            continue;
        }
        let end = stop + 1;
        let next = opener_at[end];
        if opener_at[from] + 1 < stop || range_contains(code, start) {
            start = next;
            continue;
        }
        let path = &body[from..hash.min(stop)];
        let heading = (hash < stop).then(|| &body[hash + 1..stop]);
        if !js_trim(path).is_empty() && heading.is_none_or(|heading| !js_trim(heading).is_empty()) {
            links.push((start, end));
        }
        start = next;
    }
    links
}

/// Candidate-agnostic mention scanner shared by local writes, imported apply,
/// and the mandatory historical backfill. This mirrors `scanMentionTokens`
/// with `ignoreCode: true`, including fenced and inline backtick suppression,
/// and skips names inside file links, as chat reads names.
pub fn parse_mention_handles(body: &str) -> Vec<String> {
    let mut ignored = Vec::<(usize, usize)>::new();
    let mut open_fence: Option<(char, usize, usize)> = None;
    let mut line_start = 0usize;
    for line_with_newline in body.split_inclusive('\n') {
        let line = line_with_newline
            .strip_suffix('\n')
            .unwrap_or(line_with_newline);
        let content = line.strip_suffix('\r').unwrap_or(line);
        let trimmed_start = content.trim_start_matches([' ', '\t']);
        let marker_char = trimmed_start.chars().next();
        let marker_len = marker_char.map_or(0, |marker| {
            trimmed_start.chars().take_while(|ch| *ch == marker).count()
        });
        match open_fence {
            Some((marker, minimum, start))
                if marker_char == Some(marker)
                    && marker_len >= minimum
                    && js_trim(content).chars().all(|ch| ch == marker) =>
            {
                ignored.push((start, line_start + content.len()));
                open_fence = None;
            }
            None if matches!(marker_char, Some('`' | '~')) && marker_len >= 3 => {
                open_fence = Some((marker_char.expect("matched marker"), marker_len, line_start));
            }
            _ => {}
        }
        line_start += line_with_newline.len();
    }
    if let Some((_, _, start)) = open_fence {
        ignored.push((start, body.len()));
    }

    let bytes = body.as_bytes();
    let mut index = 0usize;
    let mut open: Option<(usize, usize)> = None;
    while index < bytes.len() {
        if bytes[index] != b'`' || range_contains(&ignored, index) {
            index += 1;
            continue;
        }
        let start = index;
        while index < bytes.len() && bytes[index] == b'`' {
            index += 1;
        }
        let run = index - start;
        match open {
            None => open = Some((run, start)),
            Some((open_run, open_start)) if run == open_run => {
                ignored.push((open_start, index));
                open = None;
            }
            Some(_) => {}
        }
    }

    let links = file_link_ranges(body, &ignored);
    let mut link = 0usize;
    let chars: Vec<(usize, char)> = body.char_indices().collect();
    let mut handles = Vec::new();
    let mut seen = HashSet::new();
    for (position, (offset, ch)) in chars.iter().copied().enumerate() {
        if ch != '@' || range_contains(&ignored, offset) {
            continue;
        }
        // A file link owns its whole range, so a name inside a file's name
        // names no one. A name can't hold `@`, so one that starts before a
        // link ends before it.
        while link < links.len() && links[link].1 <= offset {
            link += 1;
        }
        if link < links.len() && links[link].0 <= offset {
            continue;
        }
        if position > 0 {
            let previous = chars[position - 1].1;
            if !is_js_whitespace(previous) && !matches!(previous, '(' | '[' | '{') {
                continue;
            }
        }
        let Some((_, first)) = chars.get(position + 1).copied() else {
            continue;
        };
        if !is_mention_alnum(first) {
            continue;
        }
        let mut raw = String::new();
        for (_, candidate) in chars.iter().skip(position + 1).copied() {
            if !is_mention_body(candidate) {
                break;
            }
            raw.push(candidate);
        }
        let Some(normalized) = normalize_mention_candidate(&raw) else {
            continue;
        };
        if seen.insert(normalized.clone()) {
            handles.push(normalized);
        }
    }
    handles
}

/// The chain depth a message this computer writes declares, which travels
/// with it so a chain of automations and agent runs stops at the cap across
/// computers: an automation's own depth, or, for an agent's message in a
/// Group while an agent run is in progress, that run's depth past 0. Only a
/// Group's messages claim, so an agent's other messages skip the read.
fn written_message_chain_depth(
    conn: &Connection,
    workspace_id: &str,
    thread_id: &str,
    author_kind: ChatActorKind,
    automation: Option<&ChatMessageAutomation>,
) -> Result<Option<u32>, DomainError> {
    if let Some(automation) = automation {
        return Ok(Some(automation.chain_depth));
    }
    if author_kind != ChatActorKind::Agent {
        return Ok(None);
    }
    let in_group: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM chat_threads t JOIN chat_channels c \
               ON c.workspace_id = t.workspace_id AND c.channel_id = t.channel_id \
             WHERE t.workspace_id = ?1 AND t.thread_id = ?2 AND c.kind = 'channel')",
            params![workspace_id, thread_id],
            |row| row.get(0),
        )
        .map_err(DomainError::sql_corrupt)?;
    if !in_group {
        return Ok(None);
    }
    Ok(dispatch::running_run_chain_depth(conn, workspace_id)?.filter(|depth| *depth > 0))
}

/// A message this computer wrote, as a Group automation's claim sees it, at
/// the chain depth its write declares.
fn group_message(
    message: &ChatMessage,
    chain_depth: Option<u32>,
) -> crate::AutomationGroupMessage<'_> {
    crate::AutomationGroupMessage {
        message_id: &message.message_id,
        thread_id: &message.thread_id,
        parent_message_id: message.parent_message_id.as_deref(),
        author_kind: message.author_kind.as_str(),
        author_display_name: &message.author_display_name,
        author_owner_display_name: message.author_owner_display_name.as_deref(),
        author_user_id: message.author_user_id.as_deref(),
        body: &message.body,
        created_at_ms: message.created_at_ms,
        automation_id: message
            .automation
            .as_ref()
            .map(|automation| automation.automation_id.as_str()),
        chain_depth,
    }
}

/// Insert the complete derived mention set for one authoritative message.
/// The caller owns the surrounding message transaction.
pub fn index_message_mentions_in_tx(
    conn: &Connection,
    workspace_id: &str,
    thread_id: &str,
    message_id: &str,
    author_kind: ChatActorKind,
    body: &str,
    created_at_ms: i64,
) -> Result<usize, DomainError> {
    let mut inserted = 0usize;
    for handle in parse_mention_handles(body) {
        inserted += conn
            .execute(
                "INSERT OR IGNORE INTO chat_mentions \
                 (workspace_id, thread_id, message_id, handle, author_kind, created_at_ms) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![
                    workspace_id,
                    thread_id,
                    message_id,
                    handle,
                    author_kind.as_str(),
                    created_at_ms
                ],
            )
            .map_err(DomainError::sql_persist)?;
    }
    Ok(inserted)
}

fn normalize_mention_handle(handle: &str) -> Result<String, DomainError> {
    normalize_mention_candidate(handle)
        .ok_or_else(|| DomainError::chat("invalid-message-body", "Mention handle is invalid."))
}

/// The chats domain bound to one workspace store. Cheap to construct per call;
/// holds only a mutable borrow of the writer.
pub struct LinkedChatStore<'a> {
    store: &'a mut EngineStore,
    /// Group automation claims this handle's committed writes took, for the
    /// caller to announce after commit.
    automation_claims: Vec<crate::AutomationClaim>,
    /// Whether keyed writes record a stage receipt. Only callers that read
    /// publication state ask for one.
    stage_receipts: bool,
}

impl<'a> LinkedChatStore<'a> {
    /// Bind the domain to a storage writer.
    pub fn new(store: &'a mut EngineStore) -> Self {
        LinkedChatStore {
            store,
            automation_claims: Vec::new(),
            stage_receipts: false,
        }
    }

    /// Record a stage receipt for each keyed thread start, send, resolve, and
    /// reaction set this handle writes.
    pub fn record_stage_receipts(&mut self, record: bool) -> &mut Self {
        self.stage_receipts = record;
        self
    }

    /// The Group automation claims committed writes took since the last call.
    /// A message this computer stores, written here or replayed from a parked
    /// coordinate, is claimed in the transaction that stores it.
    pub fn take_automation_claims(&mut self) -> Vec<crate::AutomationClaim> {
        std::mem::take(&mut self.automation_claims)
    }

    fn write_with_pending_chat_replay<T>(
        &mut self,
        workspace_id: &str,
        faults: &dyn FaultInjector,
        mutation: impl FnOnce(&Transaction<'_>) -> Result<T, DomainError>,
    ) -> Result<TxnOutcome<T>, DomainError> {
        self.write_chat_with_claims(workspace_id, faults, |tx, _| mutation(tx))
    }

    /// Run one chat write, then replay the parked coordinates it made ready.
    /// The mutation adds the Group automation claims its own messages and
    /// journaled ops took; after commit this handle keeps them with the
    /// replay's.
    fn write_chat_with_claims<T>(
        &mut self,
        workspace_id: &str,
        faults: &dyn FaultInjector,
        mutation: impl FnOnce(
            &Transaction<'_>,
            &mut Vec<crate::AutomationClaim>,
        ) -> Result<T, DomainError>,
    ) -> Result<TxnOutcome<T>, DomainError> {
        let workspace_id = workspace_id.to_owned();
        let outcome = self.store.write_with(faults, |tx| {
            let mut claims = Vec::new();
            let value = mutation(tx, &mut claims)?;
            claims.extend(
                replay_ready_pending_chat_coordinates(tx, &workspace_id, &PageReads::default())?
                    .automation_claims,
            );
            Ok::<_, DomainError>((value, claims))
        })?;
        Ok(match outcome {
            TxnOutcome::Committed((value, claims)) => {
                self.automation_claims.extend(claims);
                TxnOutcome::Committed(value)
            }
            TxnOutcome::Crashed { committed } => TxnOutcome::Crashed { committed },
        })
    }

    /// Create a channel: reserved-slug rules, per-workspace slug uniqueness, and
    /// a wire-id mapping to its own channel id (`createChannel`). `agent` kind is
    /// rejected (agent channels are provisioned via [`Self::ensure_agent_channel`]).
    pub fn create_channel(
        &mut self,
        workspace_id: &str,
        channel_id: &str,
        name: &str,
        kind: ChatChannelKind,
        now_ms: i64,
        faults: &dyn FaultInjector,
    ) -> Result<ChatChannel, DomainError> {
        self.create_group(
            workspace_id,
            channel_id,
            name,
            kind,
            ChannelGroup::default(),
            now_ms,
            faults,
        )
    }

    /// [`Self::create_channel`] with the group fields set. A `dm` or `agent`
    /// channel carries no folder.
    #[allow(clippy::too_many_arguments)]
    pub fn create_group(
        &mut self,
        workspace_id: &str,
        channel_id: &str,
        name: &str,
        kind: ChatChannelKind,
        group: ChannelGroup,
        now_ms: i64,
        faults: &dyn FaultInjector,
    ) -> Result<ChatChannel, DomainError> {
        let group = normalize_channel_group(group, kind)?;
        non_empty(
            workspace_id,
            "invalid-channel-name",
            "workspace_id must not be empty",
        )?;
        let channel_id = normalize_replicated_chat_id(channel_id, "channel id is invalid")?;
        refuse_reserved_channel_id(&channel_id)?;
        let name = normalize_channel_name(name)?;
        if kind == ChatChannelKind::Agent {
            return Err(DomainError::chat(
                "invalid-channel-kind",
                "Agent channels are provisioned automatically.",
            ));
        }
        let slug = channel_slug_for_name(&name);
        if slug.is_empty() {
            return Err(DomainError::chat(
                "invalid-channel-name",
                "Channel name must contain at least one letter or number.",
            ));
        }
        if is_agent_channel_slug(&slug) {
            return Err(DomainError::chat(
                "channel-exists",
                "Names that start with My agent are kept for agent chats.",
            ));
        }

        let ws = workspace_id.to_owned();
        let cid = channel_id;
        let slug_c = slug.clone();
        let name_c = name.clone();
        let group_c = group.clone();
        let outcome = self.write_chat_with_claims(&ws, faults, |tx, claims| {
            if channel_by_slug(tx, &ws, &slug_c)?.is_some() {
                return Err(DomainError::chat(
                    "channel-exists",
                    "A channel with that name already exists.",
                ));
            }
            // Persist the validated kind (`channel` or `dm`) — not hardcoded:
            // DM privacy depends on the stored kind (`list_personal_feed`
            // suppresses `c.kind = 'dm'`), so a requested DM must stay a DM.
            insert_channel(
                tx, &ws, &cid, &name_c, &slug_c, kind, &group_c, None, now_ms,
            )?;
            // A locally created channel's wire identity is its own id.
            record_channel_wire_id(tx, &ws, &cid, &cid)?;
            journal_local_op_in_tx(
                tx,
                &ws,
                "chat.channel.create",
                &channel_create_payload(&cid, &name_c, &slug_c, kind, &group_c, now_ms, &cid),
                now_ms,
                claims,
            )?;
            Ok::<_, DomainError>(ChatChannel {
                workspace_id: ws.clone(),
                channel_id: cid.clone(),
                name: name_c.clone(),
                slug: slug_c.clone(),
                kind,
                group: group_c.clone(),
                agent_id: None,
                created_at_ms: now_ms,
                updated_at_ms: now_ms,
            })
        })?;
        committed(outcome)
    }

    /// Idempotently ensure the well-known `general` channel exists, converging on
    /// the deterministic [`GENERAL_CHANNEL_WIRE_ID`] (`ensureGeneralChannel`).
    pub fn ensure_general_channel(
        &mut self,
        workspace_id: &str,
        now_ms: i64,
        faults: &dyn FaultInjector,
    ) -> Result<ChatChannel, DomainError> {
        non_empty(
            workspace_id,
            "invalid-channel-name",
            "workspace_id must not be empty",
        )?;
        let ws = workspace_id.to_owned();
        let slug = channel_slug_for_name(GENERAL_CHANNEL_NAME);
        let outcome = self.write_chat_with_claims(&ws, faults, |tx, claims| {
            let existing = match channel_by_slug(tx, &ws, &slug)? {
                Some(existing) => Some(existing),
                None => channel_by_id(tx, &ws, GENERAL_CHANNEL_ID)?,
            };
            if let Some(existing) = existing {
                // Backfill the well-known wire mapping so imported rows converge.
                record_channel_wire_id(tx, &ws, GENERAL_CHANNEL_WIRE_ID, &existing.channel_id)?;
                return Ok::<_, DomainError>(existing);
            }
            create_well_known_channel(
                tx,
                claims,
                &ws,
                GENERAL_CHANNEL_ID,
                GENERAL_CHANNEL_NAME,
                &slug,
                ChatChannelKind::Channel,
                None,
                GENERAL_CHANNEL_WIRE_ID,
                now_ms,
            )
        })?;
        committed(outcome)
    }

    /// Idempotently ensure one agent's chat exists, converging on that
    /// agent's [`agent_channel_wire_id`] (`ensureAgentChannel`). The default
    /// agent's chat is named [`AGENT_CHANNEL_NAME`]; another agent's chat
    /// takes the agent's name when it is created.
    pub fn ensure_agent_channel(
        &mut self,
        workspace_id: &str,
        agent_id: &str,
        agent_name: &str,
        now_ms: i64,
        faults: &dyn FaultInjector,
    ) -> Result<ChatChannel, DomainError> {
        non_empty(
            workspace_id,
            "invalid-channel-name",
            "workspace_id must not be empty",
        )?;
        if !is_agent_id(agent_id) {
            return Err(DomainError::InvalidInput {
                reason: "agent id is invalid",
            });
        }
        let name = if agent_id == DEFAULT_AGENT_ID {
            AGENT_CHANNEL_NAME.to_owned()
        } else {
            normalize_channel_name(agent_name)?
        };
        let ws = workspace_id.to_owned();
        let slug = agent_channel_slug(agent_id);
        let wire = agent_channel_wire_id(agent_id);
        let channel_id = agent_channel_id(agent_id);
        let outcome = self.write_chat_with_claims(&ws, faults, |tx, claims| {
            if let Some(mut existing) = agent_channel(tx, &ws, agent_id)? {
                record_channel_wire_id(tx, &ws, &wire, &existing.channel_id)?;
                // Sync or an upgrade may have left the chat on another slug.
                if existing.slug != slug {
                    free_agent_channel_slug(tx, &ws, agent_id, &slug)?;
                    tx.execute(
                        "UPDATE chat_channels SET slug = ?3 WHERE workspace_id = ?1 AND channel_id = ?2",
                        params![ws, existing.channel_id, slug],
                    )
                    .map_err(DomainError::sql_persist)?;
                    existing.slug = slug.clone();
                }
                return Ok::<_, DomainError>(existing);
            }
            free_agent_channel_slug(tx, &ws, agent_id, &slug)?;
            create_well_known_channel(
                tx,
                claims,
                &ws,
                &channel_id,
                &name,
                &slug,
                ChatChannelKind::Agent,
                Some(agent_id),
                &wire,
                now_ms,
            )
        })?;
        committed(outcome)
    }

    /// List channels, hiding placeholder channels (a replicated thread's guessed
    /// channel is invisible until its authoritative create arrives —
    /// `listChannels`). Ordered by `(created_at_ms, channel_id)`.
    pub fn list_channels(
        &self,
        workspace_id: &str,
    ) -> Result<Vec<ChatChannelSummary>, DomainError> {
        self.list_channels_page(workspace_id, None, MAX_LIST_ROWS)
    }

    /// Read one bounded channel page after an exclusive creation coordinate.
    pub fn list_channels_page(
        &self,
        workspace_id: &str,
        after: Option<(i64, &str)>,
        limit: i64,
    ) -> Result<Vec<ChatChannelSummary>, DomainError> {
        if !(1..=MAX_LIST_ROWS).contains(&limit) {
            return Err(DomainError::chat(
                "invalid-parameters",
                "Page limit is invalid.",
            ));
        }
        self.store.read_with(|conn| {
            let corrupt_read_state = conn
                .query_row(
                    "SELECT 1 FROM chat_thread_read_state \
                     WHERE workspace_id = ?1 \
                       AND (last_read_sequence < 0 \
                            OR last_read_sequence <> CAST(last_read_sequence AS INTEGER) \
                            OR revision < 0 \
                            OR revision <> CAST(revision AS INTEGER)) \
                     LIMIT 1",
                    params![workspace_id],
                    |_| Ok(()),
                )
                .optional()
                .map_err(DomainError::sql_corrupt)?;
            if corrupt_read_state.is_some() {
                return Err(DomainError::chat(
                    "state-corrupt",
                    "Linked chat store is corrupt.",
                ));
            }
            let account = account_read_scope(conn, workspace_id)?;
            // CROSS JOIN keeps the bounded page before the thread lookups.
            let sql = format!(
                    "WITH page AS ( \
                       SELECT ch.* FROM chat_channels ch \
                       WHERE ch.workspace_id = ?1 \
                         AND (ch.created_at_ms, ch.channel_id) > (?2, ?3) \
                         AND NOT EXISTS (SELECT 1 FROM chat_channel_placeholders p \
                           WHERE p.workspace_id = ch.workspace_id AND p.channel_id = ch.channel_id) \
                       ORDER BY ch.created_at_ms, ch.channel_id LIMIT ?4 \
                     ) \
                     SELECT ch.workspace_id, ch.channel_id, ch.name, ch.slug, ch.kind, \
                            ch.created_at_ms, ch.updated_at_ms, \
                            ch.type, ch.purpose, ch.folder_path, ch.agent_id, \
                            COALESCE(agg.thread_count, 0), COALESCE(agg.unread_count, 0), \
                            {canonical_wire_id} \
                     FROM page ch \
                     LEFT JOIN ( \
                       SELECT t.workspace_id, t.channel_id, COUNT(*) AS thread_count, \
                              SUM(CASE WHEN ?5 IS NULL \
                                OR EXISTS(SELECT 1 FROM chat_channel_wire_ids jw \
                                  JOIN chat_joined_channels jc \
                                    ON jc.workspace_id = jw.workspace_id AND jc.wire_id = jw.wire_id \
                                  WHERE jw.workspace_id = t.workspace_id AND jw.channel_id = t.channel_id) \
                              THEN MAX( \
                                (SELECT COUNT(*) FROM chat_messages m \
                                 WHERE m.workspace_id = t.workspace_id AND m.thread_id = t.thread_id) \
                                - COALESCE(rs.last_read_sequence, 0), \
                                0) - {deleted_by_count} \
                              ELSE (SELECT COUNT(*) FROM chat_messages m \
                                 WHERE m.workspace_id = t.workspace_id AND m.thread_id = t.thread_id \
                                   AND (a.last_read_message_id IS NULL \
                                     OR (m.created_at_ms, m.message_id) \
                                        > (a.last_read_created_at_ms, a.last_read_message_id))) \
                                - {deleted_by_mark} + {LATE_UNREAD_COUNT} \
                              END) AS unread_count \
                       FROM page selected CROSS JOIN chat_threads t \
                       LEFT JOIN chat_thread_read_state rs \
                         ON rs.workspace_id = t.workspace_id AND rs.thread_id = t.thread_id \
                       LEFT JOIN chat_account_thread_read_state a \
                         ON a.workspace_id = t.workspace_id AND a.account_user_id = ?5 \
                        AND a.thread_id = t.thread_id \
                       WHERE t.workspace_id = selected.workspace_id \
                         AND t.channel_id = selected.channel_id \
                       GROUP BY t.workspace_id, t.channel_id \
                     ) agg ON agg.workspace_id = ch.workspace_id AND agg.channel_id = ch.channel_id \
                     ORDER BY ch.created_at_ms, ch.channel_id",
                deleted_by_count = deleted_unread_by_count("COALESCE(rs.last_read_sequence, 0)"),
                deleted_by_mark = deleted_unread_by_mark(),
                canonical_wire_id =
                    canonical_channel_wire_id_sql("ch.workspace_id", "ch.channel_id"),
            );
            let mut stmt = conn
                .prepare_cached(&sql)
                .map_err(DomainError::sql_corrupt)?;
            let rows = stmt
                .query_map(params![workspace_id, after.map_or(i64::MIN, |value| value.0), after.map_or("", |value| value.1), limit, account], |row| {
                    let channel = map_channel_row(row)?;
                    let thread_count = row.get(11)?;
                    let unread_count = row.get(12)?;
                    let wire_id = row.get(13)?;
                    Ok(channel.map(|channel| ChatChannelSummary {
                        channel,
                        thread_count,
                        unread_count,
                        wire_id,
                    }))
                })
                .map_err(DomainError::sql_corrupt)?;
            collect(rows)
        })
    }

    /// Find a non-placeholder channel by slug (`findChannelBySlug`). The input is
    /// run through [`channel_slug_for_name`] first, so a display-name-like value
    /// (`"Client ACME  Launch"`) resolves the channel stored under its derived
    /// slug (`client-acme-launch`), matching the TS lookup. A value that derives
    /// an empty slug matches nothing.
    pub fn find_channel_by_slug(
        &self,
        workspace_id: &str,
        slug: &str,
    ) -> Result<Option<ChatChannel>, DomainError> {
        let requested = nfc(slug).to_lowercase();
        let slug = channel_slug_for_name(slug);
        if slug.is_empty() {
            return Ok(None);
        }
        self.store.read_with(|conn| {
            let exact = if is_replicated_channel_slug(&requested) {
                channel_by_slug(conn, workspace_id, &requested)?
            } else {
                None
            };
            let found = match exact {
                Some(channel) => Some(channel),
                None => channel_by_slug(conn, workspace_id, &slug)?,
            };
            match found {
                Some(ch) if !channel_is_placeholder(conn, workspace_id, &ch.channel_id)? => {
                    Ok(Some(ch))
                }
                _ => Ok(None),
            }
        })
    }

    /// Return the stable cross-machine wire identity for a local channel id.
    /// An existing channel without a mapping resolves to `None`; an unknown
    /// channel is rejected by the same precheck as the TS store.
    pub fn get_channel_wire_id(
        &self,
        workspace_id: &str,
        channel_id: &str,
    ) -> Result<Option<String>, DomainError> {
        self.store.read_with(|conn| {
            let channel = require_channel(conn, workspace_id, channel_id)?;
            wire_id_for_channel_id(conn, workspace_id, &channel.channel_id)
        })
    }

    /// Create one file-linked thread with exactly one owner. The row, search
    /// header, relay-visible op, compatibility journal row, and request ledger
    /// commit in one actor transaction.
    pub fn create_thread(
        &mut self,
        input: &CreateFileThread,
        faults: &dyn FaultInjector,
    ) -> Result<ChatThread, DomainError> {
        non_empty(
            &input.workspace_id,
            "invalid-thread-owner",
            "workspace_id must not be empty",
        )?;
        let thread_id = normalize_replicated_chat_id(&input.thread_id, "thread id is invalid")?;
        // A comment starts its chat untitled, so the thread shows its first
        // message and a delete of that message takes the words with it.
        let title = normalize_optional_thread_title(Some(&input.title))?;
        let object_id = normalize_attachment_object_id(&input.linked_object_id)?;
        let path_hint = input
            .linked_path_hint
            .as_deref()
            .map(normalize_attachment_path_hint)
            .transpose()?;
        if !persisted_nonnegative_safe(input.now_ms) {
            return Err(DomainError::chat(
                "invalid-message-body",
                "Thread timestamp is invalid.",
            ));
        }
        if input.request_id.is_empty() {
            return Err(DomainError::InvalidInput {
                reason: "idempotency key is required",
            });
        }
        let payload_hash = hash_fields(&[
            input.workspace_id.as_bytes(),
            thread_id.as_bytes(),
            title.as_bytes(),
            object_id.as_bytes(),
            path_hint.as_deref().unwrap_or_default().as_bytes(),
        ]);
        if let Some(recorded) = self
            .store
            .read_with(|conn| lookup_request(conn, &input.request_id))?
        {
            if recorded != payload_hash {
                return Err(DomainError::IdempotencyKeyReuseMismatch);
            }
            return self
                .store
                .read_with(|conn| require_thread(conn, &input.workspace_id, &thread_id));
        }

        let input = input.clone();
        let thread_id_c = thread_id.clone();
        let title_c = title.clone();
        let object_id_c = object_id.clone();
        let path_hint_c = path_hint.clone();
        let outcome = self.write_chat_with_claims(&input.workspace_id, faults, |tx, claims| {
            tx.execute(
                "INSERT INTO chat_threads \
                 (workspace_id, thread_id, title, created_at_ms, updated_at_ms, \
                  linked_object_id, linked_path_hint, linked_at_ms, channel_id) \
                 VALUES (?1, ?2, ?3, ?4, ?4, ?5, ?6, ?4, NULL)",
                params![
                    input.workspace_id,
                    thread_id_c,
                    title_c,
                    input.now_ms,
                    object_id_c,
                    path_hint_c
                ],
            )
            .map_err(DomainError::sql_persist)?;
            upsert_chat_search_index_row(
                tx,
                &input.workspace_id,
                &thread_id_c,
                CHAT_THREAD_HEADER_MESSAGE_ID,
                &chat_thread_display_title(&title_c, None),
            )
            .map_err(DomainError::sql_persist)?;
            let mut payload = serde_json::json!({
                "threadId": thread_id_c,
                "title": title_c,
                "createdAtMs": input.now_ms,
                "linkedObjectId": object_id_c,
                "linkedAtMs": input.now_ms,
            });
            if let Some(path_hint) = &path_hint_c {
                payload
                    .as_object_mut()
                    .expect("thread payload is an object")
                    .insert("linkedPathHint".to_owned(), serde_json::json!(path_hint));
            }
            journal_local_op_in_tx(
                tx,
                &input.workspace_id,
                "chat.thread.create",
                &payload,
                input.now_ms,
                claims,
            )?;
            record_request(tx, Some(&input.request_id), &payload_hash, input.now_ms)?;
            Ok::<_, DomainError>(ChatThread {
                workspace_id: input.workspace_id.clone(),
                thread_id: thread_id_c.clone(),
                title: chat_thread_display_title(&title_c, None),
                created_at_ms: input.now_ms,
                updated_at_ms: input.now_ms,
                lane: ChatThreadLane::Posts,
                channel_id: None,
                linked_object_id: Some(object_id_c.clone()),
                linked_path_hint: path_hint_c.clone(),
                linked_at_ms: Some(input.now_ms),
            })
        })?;
        committed(outcome)
    }

    /// Atomically create a channel thread and its first message in one
    /// transaction (`startChannelThread`). A failed send never strands an empty
    /// thread: the thread row, the message row (order 0), the read-cursor
    /// advance (for a human author), and both local journal entries commit
    /// together or not at all. A message without a verified relay author stays
    /// local and does not create relay-visible operations.
    pub fn start_channel_thread(
        &mut self,
        input: &StartChannelThread,
        faults: &dyn FaultInjector,
    ) -> Result<(ChatThread, ChatMessage), DomainError> {
        self.start_admitted_channel_thread(input, None, faults)
    }

    pub fn start_admitted_channel_thread(
        &mut self,
        input: &StartChannelThread,
        author_actor_key: Option<&str>,
        faults: &dyn FaultInjector,
    ) -> Result<(ChatThread, ChatMessage), DomainError> {
        if self.store.is_passive() {
            return Err(DomainError::InvalidInput {
                reason: "passive store cannot originate",
            });
        }
        refuse_local_link_author(input.author_kind)?;
        non_empty(
            &input.workspace_id,
            "invalid-channel-name",
            "workspace_id must not be empty",
        )?;
        let thread_id = normalize_replicated_chat_id(&input.thread_id, "thread id is invalid")?;
        validate_message_id(&input.message_id)?;
        if input.message_id == CHAT_THREAD_HEADER_MESSAGE_ID {
            return Err(DomainError::InvalidInput {
                reason: "message id is reserved",
            });
        }
        let title = normalize_optional_thread_title(input.title.as_deref())?;
        let options_c = normalize_poll_options(&input.options)?;
        let details_c = normalize_poll_option_details(&options_c, &input.option_details)?;
        let options_fingerprint = poll_fingerprint(&options_c, &details_c);
        let display_name = normalize_display_name(&input.author_display_name)?;
        let owner_name = normalize_agent_owner_name(
            input.author_kind != ChatActorKind::Human,
            input.author_owner_display_name.as_deref(),
        )?;
        let automation =
            normalize_message_automation(input.author_kind, input.automation.as_ref())?;
        let (author_agent_id, wake_agent_ids) = normalize_message_agents(
            input.author_kind,
            input.author_agent_id.as_deref(),
            &input.wake_agent_ids,
        )?;
        let author_reported = normalize_reported_agent(
            input.author_kind == ChatActorKind::Agent,
            input.author_reported.as_ref(),
        )?;
        let author_reported_json = reported_agent_json(author_reported.as_ref());
        let work = normalize_work_report(
            input.author_kind == ChatActorKind::Agent,
            input.work.as_ref(),
        )?;
        let work_json = work_report_json(work.as_ref());
        let automation_depth = automation
            .as_ref()
            .map(|automation| automation.chain_depth.to_string())
            .unwrap_or_default();
        let author_user_id = normalize_author_user_id(input.author_user_id.as_deref())?;
        let origin = normalize_origin(input.origin.as_deref())?;
        let body = normalize_body(&input.body)?;
        let attachments = normalize_attachments(&input.attachments)?;
        let attachment_fingerprint = attachment_fingerprint_bytes(&attachments);
        let now = input.now_ms;
        if !persisted_nonnegative_safe(now) {
            return Err(DomainError::chat(
                "invalid-message-body",
                "Thread timestamp is invalid.",
            ));
        }

        let wake_agents = wake_agent_ids.join(",");
        let mut hashed: Vec<&[u8]> = vec![
            thread_id.as_bytes(),
            input.message_id.as_bytes(),
            input.channel_id.as_bytes(),
            title.as_bytes(),
            body.as_bytes(),
            input.author_kind.as_str().as_bytes(),
            requested_name(&input.author_display_name).as_bytes(),
            input
                .author_owner_display_name
                .as_deref()
                .map_or("", requested_name)
                .as_bytes(),
            author_user_id.as_deref().unwrap_or("").as_bytes(),
            origin.as_deref().unwrap_or("").as_bytes(),
            if input.needs_decision { b"1" } else { b"0" },
            options_fingerprint.as_bytes(),
            attachment_fingerprint.as_slice(),
            automation
                .as_ref()
                .map_or("", |automation| automation.automation_id.as_str())
                .as_bytes(),
            automation_depth.as_bytes(),
            author_agent_id.as_deref().unwrap_or("").as_bytes(),
            author_reported_json.as_deref().unwrap_or("").as_bytes(),
            wake_agents.as_bytes(),
        ];
        // A message with no work report keeps the hash an earlier build
        // recorded for it, so its retry still replays.
        if let Some(work_json) = &work_json {
            hashed.push(work_json.as_bytes());
        }
        let payload_hash = hash_fields(&hashed);
        // Exactly-once pre-check (single-writer: authoritative). A committed
        // retry replays the recorded thread+message instead of hitting the PK.
        if let Some(request_id) = &input.request_id
            && let Some(recorded) = self
                .store
                .read_with(|conn| lookup_request(conn, request_id))?
        {
            if recorded != payload_hash {
                return Err(DomainError::IdempotencyKeyReuseMismatch);
            }
            let kept = self.store.read_with(|conn| {
                receipts::replayed_thread(conn, &input.workspace_id, request_id)
            })?;
            if let Some(thread) = kept {
                let message = self.reconstruct_message(&input.workspace_id, &input.message_id)?;
                return Ok((thread, message));
            }
            self.require_stage_receipt(&input.workspace_id, request_id)?;
            return self.reconstruct_thread_message(&input.workspace_id, &input.message_id);
        }

        let mut input = input.clone();
        input.thread_id = thread_id;
        let stage_receipt = self.stage_receipts;
        let title_c = title.clone();
        let body_c = body.clone();
        let display_c = display_name.clone();
        let author_user_c = author_user_id.clone();
        let origin_c = origin.clone();
        let attachments_c = attachments.clone();
        let outcome = self.write_chat_with_claims(&input.workspace_id, faults, |tx, claims| {
            let mark = (stage_receipt && input.request_id.is_some())
                .then(|| receipts::journal_mark(tx, &input.workspace_id))
                .transpose()?;
            let channel = require_channel(tx, &input.workspace_id, &input.channel_id)?;
            let channel_wire_id =
                wire_id_for_channel_id(tx, &input.workspace_id, &channel.channel_id)?;
            if !is_replicated_channel_slug(&channel.slug)
                || channel_wire_id
                    .as_deref()
                    .is_some_and(|wire_id| !is_bounded_replicated_chat_id(wire_id, 256))
            {
                return Err(DomainError::StateCorrupt {
                    reason: "chat channel identity cannot be replicated",
                });
            }
            // An agent DM is one conversation, so its new messages always join
            // the chat lane. Its older posts stay where they are.
            let lane = if channel.kind == ChatChannelKind::Agent && !input.own_thread {
                if !title_c.is_empty() {
                    return Err(DomainError::chat(
                        "invalid-thread-title",
                        "An agent DM has no posts, so its messages take no title.",
                    ));
                }
                ChatThreadLane::Chat
            } else {
                input.lane
            };
            let existing: Option<String> = if lane == ChatThreadLane::Chat {
                tx.query_row(
                    "SELECT thread_id FROM chat_threads \
                     WHERE workspace_id = ?1 AND channel_id = ?2 AND lane = 'chat' \
                     ORDER BY created_at_ms, thread_id LIMIT 1",
                    params![input.workspace_id, channel.channel_id],
                    |row| row.get(0),
                )
                .optional()
                .map_err(DomainError::sql_corrupt)?
            } else {
                None
            };
            let thread_id = existing.as_deref().unwrap_or(&input.thread_id);
            if existing.is_none() {
                tx.execute(
                    "INSERT INTO chat_threads \
                     (workspace_id, thread_id, title, created_at_ms, updated_at_ms, \
                      linked_object_id, linked_path_hint, linked_at_ms, channel_id, lane) \
                     VALUES (?1, ?2, ?3, ?4, ?4, NULL, NULL, NULL, ?5, ?6)",
                    params![
                        input.workspace_id,
                        thread_id,
                        title_c,
                        now,
                        channel.channel_id,
                        lane.as_str()
                    ],
                )
                .map_err(DomainError::sql_persist)?;
            }
            let order = next_message_order(tx, &input.workspace_id, thread_id)?;
            tx.execute(
                "INSERT INTO chat_messages \
                 (workspace_id, thread_id, message_order, message_id, author_kind, \
                  author_display_name, author_user_id, parent_message_id, origin, body, created_at_ms, author_owner_display_name, \
                  automation_id, chain_depth, author_actor_key, author_agent_id, author_reported, work) \
                 VALUES (?1, ?2, ?10, ?3, ?4, ?5, ?6, NULL, ?7, ?8, ?9, ?11, ?12, ?13, ?14, ?15, ?16, ?17)",
                params![
                    input.workspace_id,
                    thread_id,
                    input.message_id,
                    input.author_kind.as_str(),
                    display_c,
                    author_user_c,
                    origin_c,
                    body_c,
                    now,
                    order,
                    owner_name,
                    automation.as_ref().map(|automation| &automation.automation_id),
                    automation.as_ref().map(|automation| automation.chain_depth),
                    author_actor_key,
                    author_agent_id,
                    author_reported_json,
                    work_json,
                ],
            )
            .map_err(DomainError::sql_persist)?;
            dispatch::record_message_triggers(
                tx,
                &input.workspace_id,
                thread_id,
                &input.message_id,
                input.author_kind,
                origin_c.as_deref(),
                &wake_agent_ids,
                now,
            )?;
            index_message_mentions_in_tx(
                tx,
                &input.workspace_id,
                thread_id,
                &input.message_id,
                input.author_kind,
                &body_c,
                now,
            )?;
            tx.execute(
                "UPDATE chat_threads SET updated_at_ms = ?3 WHERE workspace_id = ?1 AND thread_id = ?2",
                params![input.workspace_id, thread_id, now],
            ).map_err(DomainError::sql_persist)?;
            mark_live_bookmarks_pending(tx, &input.workspace_id, thread_id, now)?;
            record_late_message(
                tx,
                &ArrivedMessage {
                    workspace_id: &input.workspace_id,
                    thread_id,
                    message_id: &input.message_id,
                    created_at_ms: now,
                    author_kind: input.author_kind.as_str(),
                    author_user_id: author_user_c.as_deref(),
                    written_here: true,
                },
                &PageReads::default(),
            )?;
            if input.author_kind == ChatActorKind::Human {
                advance_read_cursor(tx, &input.workspace_id, thread_id, order.saturating_add(1), now, None)?;
            }
            let thread = require_thread(tx, &input.workspace_id, thread_id)?;
            let display_title = &thread.title;
            upsert_chat_search_index_row(
                tx,
                &input.workspace_id,
                thread_id,
                CHAT_THREAD_HEADER_MESSAGE_ID,
                display_title,
            )
            .map_err(DomainError::sql_persist)?;
            let message_search_text =
                chat_message_search_text(&display_c, input.author_kind.as_str(), &body_c);
            upsert_chat_search_index_row(
                tx,
                &input.workspace_id,
                thread_id,
                &input.message_id,
                &message_search_text,
            )
            .map_err(DomainError::sql_persist)?;
            let chain_depth = written_message_chain_depth(
                tx,
                &input.workspace_id,
                thread_id,
                input.author_kind,
                automation.as_ref(),
            )?;
            let mut message_payload = serde_json::json!({
                "messageId": input.message_id,
                "threadId": thread_id,
                "authorKind": input.author_kind.as_str(),
                "authorDisplayName": display_c,
                "body": body_c,
                "createdAtMs": now,
            });
            let message_payload = message_payload
                .as_object_mut()
                .expect("message payload is an object");
            if let Some(owner_name) = &owner_name {
                message_payload.insert("authorOwnerDisplayName".to_owned(), serde_json::json!(owner_name));
            }
            // The depth travels so a chain of automations and agent runs
            // stops at the cap across computers. The automation and its
            // Collection stay here.
            if let Some(chain_depth) = chain_depth {
                message_payload.insert("chainDepth".to_owned(), serde_json::json!(chain_depth));
            }
            if let Some(agent_id) = &author_agent_id {
                message_payload.insert("authorAgentId".to_owned(), serde_json::json!(agent_id));
            }
            if let Some(reported) = &author_reported {
                message_payload.insert("authorReported".to_owned(), serde_json::json!(reported));
            }
            if let Some(work) = &work {
                message_payload.insert("work".to_owned(), serde_json::json!(work));
            }
            if let Some(author_user_id) = &author_user_c {
                message_payload.insert("authorUserId".to_owned(), serde_json::json!(author_user_id));
            }
            if let Some(origin) = &origin_c {
                message_payload.insert("origin".to_owned(), serde_json::json!(origin));
            }
            let replicate = author_user_c.is_some();
            if replicate {
                ensure_thread_structure_exported(
                    tx,
                    &input.workspace_id,
                    thread_id,
                    now,
                    claims,
                )?;
                journal_local_op_in_tx(
                    tx,
                    &input.workspace_id,
                    "chat.message.append",
                    &serde_json::Value::Object(message_payload.clone()),
                    now,
                    claims,
                )?;
            }
            if let Some(author_user_id) = &author_user_c
                && input.author_kind == ChatActorKind::Human
            {
                follow_thread_implicitly(
                    tx,
                    &input.workspace_id,
                    author_user_id,
                    thread_id,
                    now,
                )?;
            }
            if input.author_kind == ChatActorKind::Human {
                advance_account_read_for_own_message(
                    tx,
                    &input.workspace_id,
                    thread_id,
                    &input.message_id,
                    now,
                    author_user_c.as_deref(),
                    now,
                )?;
            }
            if input.needs_decision || !options_c.is_empty() {
                journal_decision_set(
                    tx,
                    &input.workspace_id,
                    thread_id,
                    &input.message_id,
                    ChatDecisionState::Open,
                    None,
                    &options_c,
                    &details_c,
                    None,
                    now,
                )?;
            }
            let message_attachments = add_local_attachments(
                tx,
                &input.workspace_id,
                thread_id,
                &input.message_id,
                &attachments_c,
                now,
                replicate,
                claims,
            )?;
            record_request(tx, input.request_id.as_deref(), &payload_hash, now)?;
            if let (Some(stage_key), Some(mark)) = (input.request_id.as_deref(), &mark) {
                receipts::record_receipt(
                    tx,
                    &input.workspace_id,
                    stage_key,
                    receipts::ChatStageOutcome::Written,
                    thread_id,
                    None,
                    mark,
                    receipts::StageResult::Thread(&thread),
                )?;
            }
            bump_chat_conversation_revision(tx, &input.workspace_id, thread_id)?;
            let message = ChatMessage {
                author_actor_key: author_actor_key.map(str::to_owned),
                workspace_id: input.workspace_id.clone(),
                thread_id: thread_id.to_owned(),
                message_id: input.message_id.clone(),
                message_order: order,
                author_kind: input.author_kind,
                author_display_name: display_c.clone(),
                author_owner_display_name: owner_name.clone(),
                author_user_id: author_user_c.clone(),
                parent_message_id: None,
                origin: origin_c.clone(),
                body: body_c.clone(),
                created_at_ms: now,
                automation: automation.clone(),
                link_author: None,
                author_agent_id: author_agent_id.clone(),
                author_reported: author_reported.clone(),
                work: work.clone(),
                attachments: message_attachments,
                deleted_at_ms: None,
            };
            claims.extend(claim_group_message_in_tx(tx, &input.workspace_id, &group_message(&message, chain_depth))?);
            Ok::<_, DomainError>((thread, message))
        })?;
        committed(outcome)
    }

    /// Append a message to an existing thread (`sendMessage`). A reply parent,
    /// if given, must already exist in the same thread. A message without a
    /// verified relay author stays local. A later verified message exports the
    /// thread structure before it exports that message.
    pub fn send_message(
        &mut self,
        input: &SendMessage,
        faults: &dyn FaultInjector,
    ) -> Result<ChatMessage, DomainError> {
        self.send_admitted_message(input, None, faults)
    }

    pub fn send_admitted_message(
        &mut self,
        input: &SendMessage,
        author_actor_key: Option<&str>,
        faults: &dyn FaultInjector,
    ) -> Result<ChatMessage, DomainError> {
        if self.store.is_passive() {
            return Err(DomainError::InvalidInput {
                reason: "passive store cannot originate",
            });
        }
        refuse_local_link_author(input.author_kind)?;
        non_empty(
            &input.workspace_id,
            "invalid-channel-name",
            "workspace_id must not be empty",
        )?;
        non_empty(
            &input.thread_id,
            "invalid-thread-title",
            "thread_id must not be empty",
        )?;
        validate_message_id(&input.message_id)?;
        if input.message_id == CHAT_THREAD_HEADER_MESSAGE_ID {
            return Err(DomainError::InvalidInput {
                reason: "message id is reserved",
            });
        }
        let display_name = normalize_display_name(&input.author_display_name)?;
        let owner_name = normalize_agent_owner_name(
            input.author_kind != ChatActorKind::Human,
            input.author_owner_display_name.as_deref(),
        )?;
        let automation =
            normalize_message_automation(input.author_kind, input.automation.as_ref())?;
        let (author_agent_id, wake_agent_ids) = normalize_message_agents(
            input.author_kind,
            input.author_agent_id.as_deref(),
            &input.wake_agent_ids,
        )?;
        let author_reported = normalize_reported_agent(
            input.author_kind == ChatActorKind::Agent,
            input.author_reported.as_ref(),
        )?;
        let author_reported_json = reported_agent_json(author_reported.as_ref());
        let work = normalize_work_report(
            input.author_kind == ChatActorKind::Agent,
            input.work.as_ref(),
        )?;
        let work_json = work_report_json(work.as_ref());
        let automation_depth = automation
            .as_ref()
            .map(|automation| automation.chain_depth.to_string())
            .unwrap_or_default();
        let author_user_id = normalize_author_user_id(input.author_user_id.as_deref())?;
        let origin = normalize_origin(input.origin.as_deref())?;
        let parent = match &input.parent_message_id {
            None => None,
            Some(p) if p.is_empty() => {
                return Err(DomainError::chat(
                    "invalid-message-body",
                    "Parent message id is invalid.",
                ));
            }
            Some(p) => Some(p.clone()),
        };
        let body = normalize_body(&input.body)?;
        let options_c = normalize_poll_options(&input.options)?;
        let details_c = normalize_poll_option_details(&options_c, &input.option_details)?;
        let options_fingerprint = poll_fingerprint(&options_c, &details_c);
        let attachments = normalize_attachments(&input.attachments)?;
        let attachment_fingerprint = attachment_fingerprint_bytes(&attachments);
        let now = input.now_ms;

        let wake_agents = wake_agent_ids.join(",");
        let mut hashed: Vec<&[u8]> = vec![
            input.thread_id.as_bytes(),
            input.message_id.as_bytes(),
            body.as_bytes(),
            input.author_kind.as_str().as_bytes(),
            requested_name(&input.author_display_name).as_bytes(),
            input
                .author_owner_display_name
                .as_deref()
                .map_or("", requested_name)
                .as_bytes(),
            author_user_id.as_deref().unwrap_or("").as_bytes(),
            parent.as_deref().unwrap_or("").as_bytes(),
            origin.as_deref().unwrap_or("").as_bytes(),
            if input.needs_decision { b"1" } else { b"0" },
            options_fingerprint.as_bytes(),
            attachment_fingerprint.as_slice(),
            automation
                .as_ref()
                .map_or("", |automation| automation.automation_id.as_str())
                .as_bytes(),
            automation_depth.as_bytes(),
            author_agent_id.as_deref().unwrap_or("").as_bytes(),
            author_reported_json.as_deref().unwrap_or("").as_bytes(),
            wake_agents.as_bytes(),
        ];
        // A message with no work report keeps the hash an earlier build
        // recorded for it, so its retry still replays.
        if let Some(work_json) = &work_json {
            hashed.push(work_json.as_bytes());
        }
        let payload_hash = hash_fields(&hashed);
        if let Some(request_id) = &input.request_id
            && let Some(recorded) = self
                .store
                .read_with(|conn| lookup_request(conn, request_id))?
        {
            if recorded != payload_hash {
                return Err(DomainError::IdempotencyKeyReuseMismatch);
            }
            self.require_stage_receipt(&input.workspace_id, request_id)?;
            return self.reconstruct_message(&input.workspace_id, &input.message_id);
        }

        let input = input.clone();
        let stage_receipt = self.stage_receipts;
        let display_c = display_name.clone();
        let author_user_c = author_user_id.clone();
        let origin_c = origin.clone();
        let body_c = body.clone();
        let parent_c = parent.clone();
        let attachments_c = attachments.clone();
        let outcome = self.write_chat_with_claims(&input.workspace_id, faults, |tx, claims| {
            let mark = (stage_receipt && input.request_id.is_some())
                .then(|| receipts::journal_mark(tx, &input.workspace_id))
                .transpose()?;
            require_thread(tx, &input.workspace_id, &input.thread_id)?;
            if let Some(parent_id) = &parent_c
                && !thread_has_message(tx, &input.workspace_id, &input.thread_id, parent_id)?
            {
                return Err(DomainError::chat(
                    "message-not-found",
                    "Reply parent was not found in this chat thread.",
                ));
            }
            let order = next_message_order(tx, &input.workspace_id, &input.thread_id)?;
            tx.execute(
                "INSERT INTO chat_messages \
                 (workspace_id, thread_id, message_order, message_id, author_kind, \
                  author_display_name, author_user_id, parent_message_id, origin, body, created_at_ms, author_owner_display_name, \
                  automation_id, chain_depth, author_actor_key, author_agent_id, author_reported, work) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)",
                params![
                    input.workspace_id,
                    input.thread_id,
                    order,
                    input.message_id,
                    input.author_kind.as_str(),
                    display_c,
                    author_user_c,
                    parent_c,
                    origin_c,
                    body_c,
                    now,
                    owner_name,
                    automation.as_ref().map(|automation| &automation.automation_id),
                    automation.as_ref().map(|automation| automation.chain_depth),
                    author_actor_key,
                    author_agent_id,
                    author_reported_json,
                    work_json,
                ],
            )
            .map_err(DomainError::sql_persist)?;
            dispatch::record_message_triggers(
                tx,
                &input.workspace_id,
                &input.thread_id,
                &input.message_id,
                input.author_kind,
                origin_c.as_deref(),
                &wake_agent_ids,
                now,
            )?;
            index_message_mentions_in_tx(
                tx,
                &input.workspace_id,
                &input.thread_id,
                &input.message_id,
                input.author_kind,
                &body_c,
                now,
            )?;
            tx.execute(
                "UPDATE chat_threads SET updated_at_ms = ?3 \
                 WHERE workspace_id = ?1 AND thread_id = ?2",
                params![input.workspace_id, input.thread_id, now],
            )
            .map_err(DomainError::sql_persist)?;
            // Any active live bookmark on this thread must reproject after a new
            // message (`markLiveBookmarksPending`), else the projection goes stale.
            mark_live_bookmarks_pending(tx, &input.workspace_id, &input.thread_id, now)?;
            record_late_message(
                tx,
                &ArrivedMessage {
                    workspace_id: &input.workspace_id,
                    thread_id: &input.thread_id,
                    message_id: &input.message_id,
                    created_at_ms: now,
                    author_kind: input.author_kind.as_str(),
                    author_user_id: author_user_c.as_deref(),
                    written_here: true,
                },
                &PageReads::default(),
            )?;
            // Single-user read-state rule: your own human reply is never unread —
            // catch the cursor up to this message's sequence (`order + 1`). Agent
            // replies are exactly what unread exists to surface, so they do not.
            if input.author_kind == ChatActorKind::Human {
                advance_read_cursor(
                    tx,
                    &input.workspace_id,
                    &input.thread_id,
                    order.saturating_add(1),
                    now,
                    None,
                )?;
            }
            index_replicated_chat_message_search_rows(
                tx,
                &input.workspace_id,
                &input.thread_id,
                &input.message_id,
                &display_c,
                input.author_kind.as_str(),
                &body_c,
            )?;
            let chain_depth = written_message_chain_depth(
                tx,
                &input.workspace_id,
                &input.thread_id,
                input.author_kind,
                automation.as_ref(),
            )?;
            let mut payload = serde_json::json!({
                "messageId": input.message_id,
                "threadId": input.thread_id,
                "authorKind": input.author_kind.as_str(),
                "authorDisplayName": display_c,
                "body": body_c,
                "createdAtMs": now,
            });
            let payload = payload
                .as_object_mut()
                .expect("message payload is an object");
            if let Some(owner_name) = &owner_name {
                payload.insert("authorOwnerDisplayName".to_owned(), serde_json::json!(owner_name));
            }
            if let Some(chain_depth) = chain_depth {
                payload.insert("chainDepth".to_owned(), serde_json::json!(chain_depth));
            }
            if let Some(agent_id) = &author_agent_id {
                payload.insert("authorAgentId".to_owned(), serde_json::json!(agent_id));
            }
            if let Some(reported) = &author_reported {
                payload.insert("authorReported".to_owned(), serde_json::json!(reported));
            }
            if let Some(work) = &work {
                payload.insert("work".to_owned(), serde_json::json!(work));
            }
            if let Some(author_user_id) = &author_user_c {
                payload.insert("authorUserId".to_owned(), serde_json::json!(author_user_id));
            }
            let replicate = author_user_c.is_some();
            let parent_is_exported = match &parent_c {
                Some(parent_message_id) if replicate => relay_log_has_authored_message(
                    tx,
                    &input.workspace_id,
                    &input.thread_id,
                    parent_message_id,
                )?,
                _ => false,
            };
            if let Some(parent_message_id) = &parent_c
                && parent_is_exported
            {
                payload.insert(
                    "parentMessageId".to_owned(),
                    serde_json::json!(parent_message_id),
                );
            }
            if let Some(origin) = &origin_c {
                payload.insert("origin".to_owned(), serde_json::json!(origin));
            }
            if replicate {
                ensure_thread_structure_exported(
                    tx,
                    &input.workspace_id,
                    &input.thread_id,
                    now,
                    claims,
                )?;
                journal_local_op_in_tx(
                    tx,
                    &input.workspace_id,
                    "chat.message.append",
                    &serde_json::Value::Object(payload.clone()),
                    now,
                    claims,
                )?;
            }
            if let Some(author_user_id) = &author_user_c
                && input.author_kind == ChatActorKind::Human
            {
                follow_thread_implicitly(
                    tx,
                    &input.workspace_id,
                    author_user_id,
                    &input.thread_id,
                    now,
                )?;
            }
            if input.author_kind == ChatActorKind::Human {
                advance_account_read_for_own_message(
                    tx,
                    &input.workspace_id,
                    &input.thread_id,
                    &input.message_id,
                    now,
                    author_user_c.as_deref(),
                    now,
                )?;
            }
            if input.needs_decision || !options_c.is_empty() {
                journal_decision_set(
                    tx,
                    &input.workspace_id,
                    &input.thread_id,
                    &input.message_id,
                    ChatDecisionState::Open,
                    None,
                    &options_c,
                    &details_c,
                    None,
                    now,
                )?;
            }
            let message_attachments = add_local_attachments(
                tx,
                &input.workspace_id,
                &input.thread_id,
                &input.message_id,
                &attachments_c,
                now,
                replicate,
                claims,
            )?;
            record_request(tx, input.request_id.as_deref(), &payload_hash, now)?;
            if let (Some(stage_key), Some(mark)) = (input.request_id.as_deref(), &mark) {
                receipts::record_receipt(
                    tx,
                    &input.workspace_id,
                    stage_key,
                    receipts::ChatStageOutcome::Written,
                    &input.thread_id,
                    None,
                    mark,
                    receipts::StageResult::Message,
                )?;
            }
            bump_chat_conversation_revision(tx, &input.workspace_id, &input.thread_id)?;
            let message = ChatMessage {
                author_actor_key: author_actor_key.map(str::to_owned),
                workspace_id: input.workspace_id.clone(),
                thread_id: input.thread_id.clone(),
                message_id: input.message_id.clone(),
                message_order: order,
                author_kind: input.author_kind,
                author_display_name: display_c.clone(),
                author_owner_display_name: owner_name.clone(),
                author_user_id: author_user_c.clone(),
                parent_message_id: parent_c.clone(),
                origin: origin_c.clone(),
                body: body_c.clone(),
                created_at_ms: now,
                automation: automation.clone(),
                link_author: None,
                author_agent_id: author_agent_id.clone(),
                author_reported: author_reported.clone(),
                work: work.clone(),
                attachments: message_attachments,
                deleted_at_ms: None,
            };
            claims.extend(claim_group_message_in_tx(tx, &input.workspace_id, &group_message(&message, chain_depth))?);
            Ok::<_, DomainError>(message)
        })?;
        committed(outcome)
    }

    /// Resolve a decision cell. An already-resolved winner is returned unchanged.
    pub fn resolve_decision(
        &mut self,
        input: &ResolveDecision,
        faults: &dyn FaultInjector,
    ) -> Result<ChatDecision, DomainError> {
        non_empty(
            &input.workspace_id,
            "invalid-channel-name",
            "workspace_id must not be empty",
        )?;
        let thread_id = normalize_replicated_chat_id(&input.thread_id, "thread id is invalid")?;
        validate_message_id(&input.message_id)?;
        if input.resolved_by_message_id.is_empty() {
            return Err(DomainError::chat(
                "invalid-message-body",
                "Resolving message id is invalid.",
            ));
        }
        validate_message_id(&input.resolved_by_message_id).map_err(|_| {
            DomainError::chat("invalid-message-body", "Resolving message id is invalid.")
        })?;
        if input.now_ms < 0 {
            return Err(DomainError::chat(
                "invalid-message-body",
                "Decision timestamp is invalid.",
            ));
        }
        if input.request_id.is_empty() {
            return Err(DomainError::InvalidInput {
                reason: "idempotency key is required",
            });
        }
        let payload_hash = hash_fields(&[
            thread_id.as_bytes(),
            input.message_id.as_bytes(),
            input.resolved_by_message_id.as_bytes(),
            input.chosen_option.as_deref().unwrap_or("").as_bytes(),
        ]);
        if let Some(recorded) = self
            .store
            .read_with(|conn| lookup_request(conn, &input.request_id))?
        {
            if recorded != payload_hash {
                return Err(DomainError::IdempotencyKeyReuseMismatch);
            }
            // A deleted poll is gone, so a retry fails as a fresh resolve does.
            let kept = self.store.read_with(|conn| {
                require_decision(conn, &input.workspace_id, &thread_id, &input.message_id)?;
                receipts::replayed_decision(conn, &input.workspace_id, &input.request_id)
            })?;
            if let Some(decision) = kept {
                return Ok(decision);
            }
            self.require_stage_receipt(&input.workspace_id, &input.request_id)?;
            return self.store.read_with(|conn| {
                require_decision(conn, &input.workspace_id, &thread_id, &input.message_id)
            });
        }

        let input = input.clone();
        let stage_receipt = self.stage_receipts;
        let outcome = self.write_with_pending_chat_replay(&input.workspace_id, faults, |tx| {
            let mark = stage_receipt
                .then(|| receipts::journal_mark(tx, &input.workspace_id))
                .transpose()?;
            require_thread(tx, &input.workspace_id, &thread_id)?;
            let current = require_decision(tx, &input.workspace_id, &thread_id, &input.message_id)?;
            if current.state == ChatDecisionState::Resolved {
                record_request(tx, Some(&input.request_id), &payload_hash, current.at_ms)?;
                if let Some(mark) = &mark {
                    let (outcome, winner) = match current.resolved_by_message_id.as_deref() {
                        Some(winner) if winner == input.resolved_by_message_id => {
                            (receipts::ChatStageOutcome::NoOp, None)
                        }
                        winner => (receipts::ChatStageOutcome::Lost, winner),
                    };
                    receipts::record_receipt(
                        tx,
                        &input.workspace_id,
                        &input.request_id,
                        outcome,
                        &thread_id,
                        winner,
                        mark,
                        receipts::StageResult::Decision(&current),
                    )?;
                }
                return Ok(current);
            }
            let chosen = validate_chosen_option(&current.options, input.chosen_option.as_deref())?;
            let next = current
                .at_ms
                .checked_add(1)
                .ok_or(DomainError::StateCorrupt {
                    reason: "chat decision timestamp overflowed",
                })?;
            let at_ms = input.now_ms.max(next);
            if !persisted_safe_integer(at_ms) {
                return Err(DomainError::StateCorrupt {
                    reason: "chat decision timestamp overflowed",
                });
            }
            journal_decision_set(
                tx,
                &input.workspace_id,
                &thread_id,
                &input.message_id,
                ChatDecisionState::Resolved,
                Some(&input.resolved_by_message_id),
                &current.options,
                &current.option_details,
                chosen.as_deref(),
                at_ms,
            )?;
            record_request(tx, Some(&input.request_id), &payload_hash, at_ms)?;
            let decision =
                require_decision(tx, &input.workspace_id, &thread_id, &input.message_id)?;
            if let Some(mark) = &mark {
                receipts::record_receipt(
                    tx,
                    &input.workspace_id,
                    &input.request_id,
                    receipts::ChatStageOutcome::Written,
                    &thread_id,
                    None,
                    mark,
                    receipts::StageResult::Decision(&decision),
                )?;
            }
            Ok(decision)
        })?;
        committed(outcome)
    }

    /// List visible decision cells in stable `(at_ms,message_id)` order.
    pub fn list_thread_decisions(
        &self,
        workspace_id: &str,
        thread_id: &str,
        after: Option<(i64, String)>,
        limit: i64,
    ) -> Result<Vec<ChatDecision>, DomainError> {
        if limit <= 0 || limit > MAX_MESSAGE_PAGE + 1 {
            return Err(DomainError::InvalidInput {
                reason: "decision page limit is invalid",
            });
        }
        self.store.read_with(|conn| {
            let thread = require_thread(conn, workspace_id, thread_id)?;
            let (has_after, after_ms, after_id) = chat_after(after);
            let mut stmt = conn
                .prepare_cached(
                    "SELECT d.thread_id, d.message_id, d.state, d.resolved_by_message_id, d.at_ms, \
                            d.options_json, d.chosen_option, d.option_details_json \
                     FROM chat_decisions d \
                     JOIN chat_messages m ON m.workspace_id = d.workspace_id \
                       AND m.thread_id = d.thread_id AND m.message_id = d.message_id \
                     WHERE d.workspace_id = ?1 AND d.thread_id = ?2 \
                       AND (?3 = 0 OR d.at_ms > ?4 OR (d.at_ms = ?4 AND d.message_id > ?5)) \
                     ORDER BY d.at_ms, d.message_id LIMIT ?6",
                )
                .map_err(DomainError::sql_corrupt)?;
            let rows = stmt
                .query_map(
                    params![
                        workspace_id,
                        thread.thread_id,
                        has_after,
                        after_ms,
                        after_id,
                        limit
                    ],
                    map_decision_row,
                )
                .map_err(DomainError::sql_corrupt)?;
            collect(rows)
        })
    }

    /// Replay a previously-committed `start_channel_thread` for an exactly-once
    /// retry: reads the durable thread + message rows by their caller-supplied ids.
    fn reconstruct_thread_message(
        &self,
        workspace_id: &str,
        message_id: &str,
    ) -> Result<(ChatThread, ChatMessage), DomainError> {
        self.store.read_with(|conn| {
            let message = require_message(conn, workspace_id, message_id)?;
            let thread = require_thread(conn, workspace_id, &message.thread_id)?;
            Ok((thread, message))
        })
    }

    /// Replay a previously-committed `send_message` for an exactly-once retry.
    fn reconstruct_message(
        &self,
        workspace_id: &str,
        message_id: &str,
    ) -> Result<ChatMessage, DomainError> {
        self.store
            .read_with(|conn| require_message(conn, workspace_id, message_id))
    }

    /// One message with its attachments. A Group automation reads a message
    /// whose body its claim carried truncated.
    pub fn get_message(
        &self,
        workspace_id: &str,
        message_id: &str,
    ) -> Result<ChatMessage, DomainError> {
        self.reconstruct_message(workspace_id, message_id)
    }

    /// Threads in the workspace, ordered by `(created_at_ms, thread_id)` with
    /// an exclusive keyset coordinate.
    pub fn list_threads(
        &self,
        workspace_id: &str,
        after: Option<(i64, String)>,
        limit: i64,
    ) -> Result<Vec<ChatThread>, DomainError> {
        validate_chat_page_limit(limit)?;
        let (has_after, after_created_at_ms, after_thread_id) = chat_after(after);
        self.store.read_with(|conn| {
            let mut stmt = conn
                .prepare_cached(
                    "SELECT t.workspace_id, t.thread_id, t.title, t.created_at_ms, t.updated_at_ms, \
                     t.channel_id, t.linked_object_id, t.linked_path_hint, t.linked_at_ms, t.lane, \
                     (SELECT m.body FROM chat_messages m \
                      WHERE m.workspace_id = t.workspace_id AND m.thread_id = t.thread_id \
                      ORDER BY m.created_at_ms, m.message_id LIMIT 1), \
                     EXISTS(SELECT 1 FROM chat_channels c \
                       WHERE c.workspace_id = t.workspace_id AND c.channel_id = t.channel_id) \
                     FROM chat_threads t WHERE t.workspace_id = ?1 \
                       AND (?2 = 0 OR (t.created_at_ms, t.thread_id) > (?3, ?4)) \
                     ORDER BY t.created_at_ms, t.thread_id LIMIT ?5",
                )
                .map_err(DomainError::sql_corrupt)?;
            let rows = stmt
                .query_map(
                    params![
                        workspace_id,
                        has_after,
                        after_created_at_ms,
                        after_thread_id,
                        limit
                    ],
                    map_thread_row,
                )
                .map_err(DomainError::sql_corrupt)?;
            collect(rows)
        })
    }

    /// Full per-thread aggregate for one real channel, newest activity first.
    pub fn list_channel_threads(
        &self,
        workspace_id: &str,
        channel_id: &str,
        after: Option<(i64, String)>,
        limit: i64,
    ) -> Result<Vec<ChannelThreadSummary>, DomainError> {
        self.list_channel_threads_in_lane(
            workspace_id,
            channel_id,
            ChatThreadLane::Posts,
            after,
            limit,
        )
    }

    /// [`Self::list_channel_threads`] for one lane. The posts lane is the
    /// group's feed; the chat lane holds its running conversation.
    pub fn list_channel_threads_in_lane(
        &self,
        workspace_id: &str,
        channel_id: &str,
        lane: ChatThreadLane,
        after: Option<(i64, String)>,
        limit: i64,
    ) -> Result<Vec<ChannelThreadSummary>, DomainError> {
        validate_chat_page_limit(limit)?;
        let (has_after, after_updated_at_ms, after_thread_id) = chat_after(after);
        self.store.read_with(|conn| {
            let channel = require_channel(conn, workspace_id, channel_id)?;
            let account = account_read_scope_for_channel(conn, workspace_id, &channel.channel_id)?;
            // One page query carries every per-thread aggregate as a correlated
            // index lookup, so a full page costs a fixed number of statements
            // instead of five point queries per thread.
            let page = {
                let sql = format!(
                        "SELECT t.workspace_id, t.thread_id, t.title, t.created_at_ms, \
                                t.updated_at_ms, t.channel_id, t.linked_object_id, \
                                t.linked_path_hint, t.linked_at_ms, t.lane, \
                                (SELECT m.body FROM chat_messages m \
                                 WHERE m.workspace_id = t.workspace_id \
                                   AND m.thread_id = t.thread_id \
                                 ORDER BY m.created_at_ms, m.message_id LIMIT 1), \
                                EXISTS(SELECT 1 FROM chat_channels c \
                                  WHERE c.workspace_id = t.workspace_id \
                                    AND c.channel_id = t.channel_id), \
                                (SELECT COUNT(*) FROM chat_messages m \
                                 WHERE m.workspace_id = t.workspace_id \
                                   AND m.thread_id = t.thread_id), \
                                r.last_read_sequence, \
                                (SELECT COUNT(*) FROM chat_decisions d \
                                 JOIN chat_messages m ON m.workspace_id = d.workspace_id \
                                   AND m.thread_id = d.thread_id \
                                   AND m.message_id = d.message_id \
                                 WHERE d.workspace_id = t.workspace_id \
                                   AND d.thread_id = t.thread_id AND d.state = 'open'), \
                                (SELECT m.message_id FROM chat_messages m \
                                 WHERE m.workspace_id = t.workspace_id \
                                   AND m.thread_id = t.thread_id \
                                 ORDER BY m.created_at_ms, m.message_id LIMIT 1), \
                                CASE WHEN ?8 IS NULL THEN NULL ELSE \
                                (SELECT COUNT(*) FROM chat_messages m \
                                 WHERE m.workspace_id = t.workspace_id \
                                   AND m.thread_id = t.thread_id \
                                   AND m.message_order < COALESCE({FIRST_LATE_ORDER}, \
                                     (SELECT u.message_order FROM chat_messages u \
                                      WHERE u.workspace_id = t.workspace_id \
                                        AND u.thread_id = t.thread_id \
                                        AND u.deleted_at_ms IS NULL \
                                        AND (a.last_read_message_id IS NULL \
                                          OR (u.created_at_ms, u.message_id) \
                                             > (a.last_read_created_at_ms, a.last_read_message_id)) \
                                      ORDER BY u.created_at_ms, u.message_id LIMIT 1), \
                                     9223372036854775807)) END, \
                                CASE WHEN ?8 IS NULL THEN NULL ELSE \
                                (SELECT COUNT(*) FROM chat_messages m \
                                 WHERE m.workspace_id = t.workspace_id \
                                   AND m.thread_id = t.thread_id \
                                   AND (a.last_read_message_id IS NULL \
                                     OR (m.created_at_ms, m.message_id) \
                                        > (a.last_read_created_at_ms, a.last_read_message_id))) \
                                - {deleted_by_mark} + {LATE_UNREAD_COUNT} END, \
                                CASE WHEN ?8 IS NULL THEN {deleted_by_count} ELSE 0 END, \
                                CASE WHEN ?8 IS NULL THEN \
                                (SELECT u.message_order FROM chat_messages u \
                                 WHERE u.workspace_id = t.workspace_id \
                                   AND u.thread_id = t.thread_id \
                                   AND u.deleted_at_ms IS NULL \
                                   AND u.message_order >= COALESCE(r.last_read_sequence, 0) \
                                 ORDER BY u.created_at_ms, u.message_id LIMIT 1) END \
                         FROM chat_threads t \
                         LEFT JOIN chat_thread_read_state r \
                           ON r.workspace_id = t.workspace_id AND r.thread_id = t.thread_id \
                         LEFT JOIN chat_account_thread_read_state a \
                           ON a.workspace_id = t.workspace_id AND a.account_user_id = ?8 \
                          AND a.thread_id = t.thread_id \
                         WHERE t.workspace_id = ?1 AND t.channel_id = ?2 AND t.lane = ?7 \
                           AND (?3 = 0 OR t.updated_at_ms < ?4 \
                             OR (t.updated_at_ms = ?4 AND t.thread_id < ?5)) \
                         ORDER BY t.updated_at_ms DESC, t.thread_id DESC LIMIT ?6",
                    deleted_by_count = deleted_unread_by_count("COALESCE(r.last_read_sequence, 0)"),
                    deleted_by_mark = deleted_unread_by_mark(),
                );
                let mut stmt = conn
                    .prepare_cached(&sql)
                    .map_err(DomainError::sql_corrupt)?;
                let rows = stmt
                    .query_map(
                        params![
                            workspace_id,
                            channel.channel_id,
                            has_after,
                            after_updated_at_ms,
                            after_thread_id,
                            limit,
                            lane.as_str(),
                            account
                        ],
                        |row| {
                            let thread = map_thread_row(row)?;
                            let message_count: i64 = row.get(12)?;
                            let stored_read_sequence: Option<i64> = row.get(13)?;
                            let open_decision_count: i64 = row.get(14)?;
                            let opening_message_id: Option<String> = row.get(15)?;
                            let account_read: Option<(i64, i64)> =
                                match (row.get::<_, Option<i64>>(16)?, row.get::<_, Option<i64>>(17)?) {
                                    (Some(position), Some(unread)) => Some((position, unread)),
                                    _ => None,
                                };
                            let deleted_unread: i64 = row.get(18)?;
                            let local_place: Option<i64> = row.get(19)?;
                            Ok(thread.map(|thread| {
                                (
                                    thread,
                                    message_count,
                                    stored_read_sequence,
                                    account_read,
                                    deleted_unread,
                                    local_place,
                                    open_decision_count,
                                    opening_message_id,
                                )
                            }))
                        },
                    )
                    .map_err(DomainError::sql_corrupt)?;
                collect(rows)?
            };
            let mut validated = Vec::with_capacity(page.len());
            for (
                thread,
                message_count,
                stored_read_sequence,
                account_read,
                deleted_unread,
                local_place,
                open_decision_count,
                opening_id,
            ) in page
            {
                if !persisted_nonnegative_safe(message_count) {
                    return Err(DomainError::StateCorrupt {
                        reason: "channel summary message count is corrupt",
                    });
                }
                let stored_read_sequence = stored_read_sequence.unwrap_or(0);
                if !persisted_nonnegative_safe(stored_read_sequence) {
                    return Err(DomainError::StateCorrupt {
                        reason: "channel summary read cursor is corrupt",
                    });
                }
                // The place is the arrival position of the earliest unread
                // message that isn't deleted, in the order the thread shows,
                // so the New divider indexes that message. Unread is after
                // the account's mark, late behind it, or past the local read
                // count. With none, the place is the count.
                let (last_read_sequence, unread_count) = match account_read {
                    Some((position, unread)) => (position.min(message_count), unread.min(message_count)),
                    None => {
                        let read = stored_read_sequence.min(message_count);
                        (
                            local_place.unwrap_or(message_count).min(message_count),
                            message_count - read - deleted_unread,
                        )
                    }
                };
                if !persisted_nonnegative_safe(open_decision_count) {
                    return Err(DomainError::StateCorrupt {
                        reason: "channel summary decision count is corrupt",
                    });
                }
                validated.push((
                    thread,
                    message_count,
                    last_read_sequence,
                    unread_count,
                    open_decision_count,
                    opening_id,
                ));
            }
            let opening_ids: Vec<String> = validated
                .iter()
                .filter_map(|(_, _, _, _, _, opening_id)| opening_id.clone())
                .collect();
            let mut opening_messages: HashMap<String, ChatMessage> = if opening_ids.is_empty() {
                HashMap::new()
            } else {
                let opening_ids_json =
                    serde_json::to_string(&opening_ids).map_err(|_| DomainError::StateCorrupt {
                        reason: "opening message id set is corrupt",
                    })?;
                let mut stmt = conn
                    .prepare_cached(
                        "SELECT workspace_id, thread_id, message_order, message_id, author_kind, \
                         author_display_name, author_user_id, parent_message_id, origin, body, \
                         created_at_ms, author_owner_display_name, automation_id, chain_depth, author_actor_key, \
                         link_grant_id, link_principal_id, author_agent_id, author_reported, agent_connection_id, work, deleted_at_ms \
                         FROM chat_messages WHERE workspace_id = ?1 \
                           AND message_id IN (SELECT value FROM json_each(?2))",
                    )
                    .map_err(DomainError::sql_corrupt)?;
                let rows = stmt
                    .query_map(params![workspace_id, opening_ids_json], map_message_row)
                    .map_err(DomainError::sql_corrupt)?;
                let mut messages: Vec<ChatMessage> = collect(rows)?;
                hydrate_attachments_for_messages(conn, workspace_id, &mut messages)?;
                messages
                    .into_iter()
                    .map(|message| (message.message_id.clone(), message))
                    .collect()
            };
            let mut reactions = active_reactions_for_messages(conn, workspace_id, &opening_ids)?;
            let thread_ids: Vec<String> = validated
                .iter()
                .map(|(thread, ..)| thread.thread_id.clone())
                .collect();
            let mut work = stream::thread_work(conn, workspace_id, &thread_ids)?;
            let mut summaries = Vec::with_capacity(validated.len());
            for (
                thread,
                message_count,
                last_read_sequence,
                unread_count,
                open_decision_count,
                opening_id,
            ) in validated
            {
                let opening_message = opening_id
                    .and_then(|opening_id| opening_messages.remove(&opening_id))
                    .map(|message| ChannelOpeningMessage {
                        author_actor_key: message.author_actor_key,
                        origin: message.origin,
                        reactions: reactions.remove(&message.message_id).unwrap_or_default(),
                        body_snippet: opening_message_body_snippet(&message.body),
                        message_id: message.message_id,
                        author_kind: message.author_kind,
                        author_display_name: message.author_display_name,
                        author_owner_display_name: message.author_owner_display_name,
                        author_user_id: message.author_user_id,
                        created_at_ms: message.created_at_ms,
                        automation: message.automation,
                        link_author: message.link_author,
                        author_reported: message.author_reported,
                        author_agent_id: message.author_agent_id,
                        deleted_at_ms: message.deleted_at_ms,
                    });
                summaries.push(ChannelThreadSummary {
                    work: work.remove(&thread.thread_id),
                    thread,
                    message_count,
                    last_read_sequence,
                    unread_count,
                    open_decision_count,
                    opening_message,
                });
            }
            Ok(summaries)
        })
    }

    /// File-linked threads by stable object identity, ordered by
    /// `(created_at_ms, thread_id)` with an exclusive keyset coordinate.
    pub fn list_threads_for_file(
        &self,
        workspace_id: &str,
        object_id: &str,
        after: Option<(i64, String)>,
        limit: i64,
    ) -> Result<Vec<FileChatThread>, DomainError> {
        let object_id = object_id.trim_matches(is_js_trim_ws);
        if object_id.is_empty() || object_id.encode_utf16().count() > 200 {
            return Err(DomainError::chat(
                "invalid-path",
                "Linked file object id is invalid.",
            ));
        }
        validate_chat_page_limit(limit)?;
        let (has_after, after_created_at_ms, after_thread_id) = chat_after(after);
        self.store.read_with(|conn| {
            let mut stmt = conn
                .prepare_cached(
                    "SELECT t.workspace_id, t.thread_id, t.title, t.created_at_ms, \
                            t.updated_at_ms, t.channel_id, t.linked_object_id, \
                            t.linked_path_hint, t.linked_at_ms, t.lane, \
                            (SELECT m.body FROM chat_messages m \
                             WHERE m.workspace_id = t.workspace_id \
                               AND m.thread_id = t.thread_id \
                             ORDER BY m.created_at_ms, m.message_id LIMIT 1), \
                            EXISTS(SELECT 1 FROM chat_channels c \
                              WHERE c.workspace_id = t.workspace_id \
                                AND c.channel_id = t.channel_id) \
                     FROM chat_threads t \
                     WHERE t.workspace_id = ?1 AND t.linked_object_id = ?2 \
                       AND (?3 = 0 OR t.created_at_ms > ?4 \
                         OR (t.created_at_ms = ?4 AND t.thread_id > ?5)) \
                     ORDER BY t.created_at_ms, t.thread_id LIMIT ?6",
                )
                .map_err(DomainError::sql_corrupt)?;
            let rows = stmt
                .query_map(
                    params![
                        workspace_id,
                        object_id,
                        has_after,
                        after_created_at_ms,
                        after_thread_id,
                        limit
                    ],
                    map_file_thread_row,
                )
                .map_err(DomainError::sql_corrupt)?;
            collect(rows)
        })
    }

    /// Point lookup used by the shared-channel write gate. Every well-formed
    /// miss, foreign-workspace thread, and file-linked thread returns `None`.
    pub fn find_thread_channel_id(
        &self,
        workspace_id: &str,
        thread_id: &str,
    ) -> Result<Option<String>, DomainError> {
        self.store.read_with(|conn| {
            conn.query_row(
                "SELECT channel_id FROM chat_threads \
                 WHERE workspace_id = ?1 AND thread_id = ?2",
                params![workspace_id, thread_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(DomainError::sql_corrupt)
            .map(Option::flatten)
        })
    }

    /// Visible attachments for a present workspace thread, ordered by
    /// `(created_at_ms, attachment_id)`. The message inner join hides retained
    /// orphan attachment rows without deleting them.
    pub fn list_thread_attachments(
        &self,
        workspace_id: &str,
        thread_id: &str,
        after: Option<(i64, String)>,
        limit: i64,
    ) -> Result<Vec<ChatAttachment>, DomainError> {
        validate_chat_page_limit(limit)?;
        let (has_after, after_created_at_ms, after_attachment_id) = chat_after(after);
        self.store.read_with(|conn| {
            require_thread(conn, workspace_id, thread_id)?;
            let mut stmt = conn
                .prepare_cached(
                    "SELECT a.attachment_id, a.thread_id, a.message_id, a.target_kind, \
                            a.object_id, a.path_hint, a.heading_text, a.heading_anchor, \
                            a.heading_occurrence, a.created_at_ms \
                     FROM chat_attachments a JOIN chat_messages m \
                       ON m.workspace_id = a.workspace_id AND m.thread_id = a.thread_id \
                      AND m.message_id = a.message_id \
                     WHERE a.workspace_id = ?1 AND a.thread_id = ?2 \
                       AND (?3 = 0 OR a.created_at_ms > ?4 \
                         OR (a.created_at_ms = ?4 AND a.attachment_id > ?5)) \
                     ORDER BY a.created_at_ms, a.attachment_id LIMIT ?6",
                )
                .map_err(DomainError::sql_corrupt)?;
            let rows = stmt
                .query_map(
                    params![
                        workspace_id,
                        thread_id,
                        has_after,
                        after_created_at_ms,
                        after_attachment_id,
                        limit
                    ],
                    map_attachment_row,
                )
                .map_err(DomainError::sql_corrupt)?;
            collect(rows)
        })
    }

    /// Idempotently derive missing mention rows for every authoritative
    /// message in a workspace. Workspace readiness runs this before exposing
    /// mention reads or the eligible-trigger scanner.
    pub fn backfill_mentions(
        &mut self,
        workspace_id: &str,
        faults: &dyn FaultInjector,
    ) -> Result<i64, DomainError> {
        non_empty(
            workspace_id,
            "invalid-channel-name",
            "workspace_id must not be empty",
        )?;
        let marker_id = mention_backfill_marker_id(workspace_id);
        let marker_hash = hash_fields(&[b"chat-mention-backfill-v1", workspace_id.as_bytes()]);
        let outcome = self.write_with_pending_chat_replay(workspace_id, faults, |tx| {
            let complete: bool = tx
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM engine_requests \
                     WHERE request_id = ?1 AND kind = 'chat-mention-backfill')",
                    params![marker_id],
                    |row| row.get(0),
                )
                .map_err(DomainError::sql_corrupt)?;
            if complete {
                return Ok::<_, DomainError>(0);
            }
            let mut stmt = tx
                .prepare(
                    "SELECT thread_id, message_id, author_kind, body, created_at_ms \
                     FROM chat_messages WHERE workspace_id = ?1 \
                     ORDER BY created_at_ms, message_id",
                )
                .map_err(DomainError::sql_corrupt)?;
            let rows = stmt
                .query_map(params![workspace_id], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, String>(3)?,
                        row.get::<_, i64>(4)?,
                    ))
                })
                .map_err(DomainError::sql_corrupt)?;
            let messages: Vec<_> = rows
                .collect::<Result<_, _>>()
                .map_err(DomainError::sql_corrupt)?;
            drop(stmt);
            let mut inserted = 0usize;
            for (thread_id, message_id, author_kind, body, created_at_ms) in messages {
                let author_kind = ChatActorKind::from_db(&author_kind)?;
                inserted += index_message_mentions_in_tx(
                    tx,
                    workspace_id,
                    &thread_id,
                    &message_id,
                    author_kind,
                    &body,
                    created_at_ms,
                )?;
            }
            let inserted = i64::try_from(inserted).map_err(|_| DomainError::StateCorrupt {
                reason: "mention backfill count overflowed",
            })?;
            // This existing bookkeeping ledger is workspace-keyed through the
            // deterministic marker id. The marker commits with the final
            // derived rows, so a crash can expose neither half-completion nor
            // a false-complete scan.
            tx.execute(
                "INSERT INTO engine_requests \
                 (request_id, payload_hash, result_seq, committed_at, kind) \
                 VALUES (?1, ?2, -1, 0, 'chat-mention-backfill')",
                params![marker_id, marker_hash],
            )
            .map_err(DomainError::sql_persist)?;
            Ok(inserted)
        })?;
        committed(outcome)
    }

    /// Mention rows for a normalized handle in ascending message-coordinate
    /// order. Inner joins fail closed over missing messages or threads. A
    /// message that already woke a dohc agent is that agent's work, so it is
    /// left out.
    pub fn list_mentions_for_handle(
        &self,
        workspace_id: &str,
        handle: &str,
        after: Option<MentionCursor>,
        limit: i64,
    ) -> Result<Vec<ChatMention>, DomainError> {
        validate_chat_page_limit(limit)?;
        let handle = normalize_mention_handle(handle)?;
        let (has_after, after_created_at_ms, after_message_id) = match after {
            Some(after) => (1_i64, after.created_at_ms, after.message_id),
            None => (0_i64, 0_i64, String::new()),
        };
        self.store.read_with(|conn| {
            let mut stmt = conn
                .prepare_cached(
                    "SELECT x.thread_id, x.message_id, x.handle, x.author_kind, x.created_at_ms \
                     FROM chat_mentions x \
                     JOIN chat_messages m ON m.workspace_id = x.workspace_id \
                       AND m.thread_id = x.thread_id AND m.message_id = x.message_id \
                     JOIN chat_threads t ON t.workspace_id = x.workspace_id \
                       AND t.thread_id = x.thread_id \
                     WHERE x.workspace_id = ?1 AND x.handle = ?2 \
                       AND NOT EXISTS (SELECT 1 FROM chat_dispatch_ledger l \
                         WHERE l.workspace_id = x.workspace_id \
                           AND l.trigger_message_id = x.message_id) \
                       AND (?3 = 0 OR x.created_at_ms > ?4 \
                         OR (x.created_at_ms = ?4 AND x.message_id > ?5)) \
                     ORDER BY x.created_at_ms, x.message_id LIMIT ?6",
                )
                .map_err(DomainError::sql_corrupt)?;
            let rows = stmt
                .query_map(
                    params![
                        workspace_id,
                        handle,
                        has_after,
                        after_created_at_ms,
                        after_message_id,
                        limit
                    ],
                    |row| {
                        let thread_id: String = row.get(0)?;
                        let message_id: String = row.get(1)?;
                        let handle: String = row.get(2)?;
                        let author_kind: String = row.get(3)?;
                        let created_at_ms: i64 = row.get(4)?;
                        Ok(
                            ChatActorKind::from_db(&author_kind).map(|author_kind| ChatMention {
                                thread_id,
                                message_id,
                                handle,
                                author_kind,
                                created_at_ms,
                            }),
                        )
                    },
                )
                .map_err(DomainError::sql_corrupt)?;
            collect(rows)
        })
    }

    /// One reader's unread requests, oldest first.
    pub fn list_agent_unread_requests(
        &self,
        workspace_id: &str,
        reader: &AgentReader,
        after: Option<(i64, String)>,
        limit: i64,
    ) -> Result<Vec<ChatAgentRequest>, DomainError> {
        self.agent_requests(
            workspace_id,
            reader,
            None,
            None,
            after,
            limit,
            false,
            map_agent_request,
        )
    }

    /// One reader's unread requests after `after`, oldest first, with what a
    /// waiting agent shows. A Group or thread filter narrows them.
    #[allow(clippy::too_many_arguments)]
    pub fn list_agent_requests_page(
        &self,
        workspace_id: &str,
        reader: &AgentReader,
        channel_id: Option<&str>,
        thread_id: Option<&str>,
        after: Option<(i64, String)>,
        limit: i64,
    ) -> Result<Vec<ChatAgentRequestDetail>, DomainError> {
        self.agent_requests(
            workspace_id,
            reader,
            channel_id,
            thread_id,
            after,
            limit,
            true,
            |row| {
                let request = match map_agent_request(row)? {
                    Ok(request) => request,
                    Err(error) => return Ok(Err(error)),
                };
                let author_display_name: String = row.get(4)?;
                let body: String = row.get(5)?;
                let channel_id: Option<String> = row.get(6)?;
                let channel = match channel_id {
                    None => None,
                    Some(channel_id) => {
                        let kind: String = row.get(7)?;
                        let kind = match ChatChannelKind::from_db(&kind) {
                            Ok(kind) => kind,
                            Err(error) => return Ok(Err(error)),
                        };
                        Some(ChatAgentRequestChannel {
                            channel_id,
                            kind,
                            name: row.get(8)?,
                            slug: row.get(9)?,
                            purpose: row.get(10)?,
                        })
                    }
                };
                Ok(Ok(ChatAgentRequestDetail {
                    request,
                    channel,
                    author_display_name,
                    body,
                }))
            },
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn agent_requests<T>(
        &self,
        workspace_id: &str,
        reader: &AgentReader,
        channel_id: Option<&str>,
        thread_id: Option<&str>,
        after: Option<(i64, String)>,
        limit: i64,
        detail: bool,
        map: impl FnMut(&rusqlite::Row<'_>) -> rusqlite::Result<Result<T, DomainError>>,
    ) -> Result<Vec<T>, DomainError> {
        validate_chat_page_limit(limit)?;
        let reader = reader.clone().normalized()?;
        let (has_after, after_created_at_ms, after_message_id) = chat_after(after);
        let sql = agent_requests_sql(&reader, detail);
        self.store.read_with(|conn| {
            let place = agent_reader(conn, workspace_id, &reader)?;
            let mut stmt = conn
                .prepare_cached(&sql)
                .map_err(DomainError::sql_corrupt)?;
            let rows = match reader.requester_rule() {
                Some((handle, requesters, unattributed_counts)) => {
                    let requesters =
                        serde_json::to_string(requesters).expect("a list of accounts serializes");
                    stmt.query_map(
                        params![
                            workspace_id,
                            place,
                            has_after,
                            after_created_at_ms,
                            after_message_id,
                            limit,
                            channel_id,
                            thread_id,
                            handle,
                            requesters,
                            i64::from(unattributed_counts)
                        ],
                        map,
                    )
                }
                None => stmt.query_map(
                    params![
                        workspace_id,
                        place,
                        has_after,
                        after_created_at_ms,
                        after_message_id,
                        limit,
                        channel_id,
                        thread_id
                    ],
                    map,
                ),
            }
            .map_err(DomainError::sql_corrupt)?;
            collect(rows)
        })
    }

    /// Threads whose latest message is human-authored and beyond the reader's
    /// place, or that hold a late message the reader has not seen, newest
    /// coordinate first. An unnamed reader skips agent chats and threads whose
    /// latest, or late, message is not its person's.
    pub fn list_agent_unread_threads(
        &self,
        workspace_id: &str,
        reader: &AgentReader,
        after: Option<(i64, String)>,
        limit: i64,
    ) -> Result<Vec<AgentUnreadThreadRow>, DomainError> {
        validate_chat_page_limit(limit)?;
        let reader = reader.clone().normalized()?;
        let skips_agent_chats = i64::from(matches!(reader, AgentReader::Unnamed { .. }));
        // An unnamed reader's unread thread ends with its person's post.
        let (_, requesters, unattributed_counts) =
            reader.requester_rule().unwrap_or(("", &[], false));
        let requesters = serde_json::to_string(requesters).expect("a list of accounts serializes");
        let (has_after, after_created_at_ms, after_message_id) = chat_after(after);
        self.store.read_with(|conn| {
            let place = agent_reader(conn, workspace_id, &reader)?;
            let mut stmt = conn
                .prepare_cached(&format!(
                    "SELECT t.workspace_id, t.thread_id, t.title, t.created_at_ms, \
                            t.updated_at_ms, t.channel_id, t.linked_object_id, \
                            t.linked_path_hint, t.linked_at_ms, t.lane, \
                            (SELECT m.body FROM chat_messages m \
                             WHERE m.workspace_id = t.workspace_id \
                               AND m.thread_id = t.thread_id \
                             ORDER BY m.created_at_ms, m.message_id LIMIT 1), \
                            EXISTS(SELECT 1 FROM chat_channels c \
                              WHERE c.workspace_id = t.workspace_id \
                                AND c.channel_id = t.channel_id), \
                            latest.created_at_ms, latest.message_id, \
                            COALESCE(ars.last_read_created_at_ms, 0), \
                            COALESCE(ars.last_read_message_id, '') \
                     FROM chat_threads t \
                     CROSS JOIN chat_messages latest \
                       ON latest.workspace_id = t.workspace_id \
                      AND latest.message_id = (SELECT m.message_id FROM chat_messages m \
                        WHERE m.workspace_id = t.workspace_id \
                          AND m.thread_id = t.thread_id \
                        ORDER BY m.created_at_ms DESC, m.message_id DESC LIMIT 1) \
                     LEFT JOIN chat_agent_read_state ars \
                       ON ars.workspace_id = t.workspace_id \
                      AND ars.agent_id = ?6 AND ars.thread_id = t.thread_id \
                     WHERE t.workspace_id = ?1 \
                       AND ((latest.author_kind = 'human' \
                         AND (ars.thread_id IS NULL \
                           OR latest.created_at_ms > ars.last_read_created_at_ms \
                           OR (latest.created_at_ms = ars.last_read_created_at_ms \
                             AND latest.message_id > ars.last_read_message_id)) \
                         AND (?7 = 0 OR ({own}))) \
                       OR EXISTS (SELECT 1 FROM chat_late_messages late \
                         JOIN chat_messages lm ON lm.workspace_id = late.workspace_id \
                           AND lm.message_id = late.message_id \
                         WHERE late.workspace_id = t.workspace_id \
                           AND late.reader_kind = 'agent' AND late.reader_id = ?6 \
                           AND late.thread_id = t.thread_id \
                           AND (?7 = 0 OR ({own_late})))) \
                       AND (?2 = 0 OR latest.created_at_ms < ?3 \
                         OR (latest.created_at_ms = ?3 AND latest.message_id < ?4)) \
                       AND (?7 = 0 OR NOT EXISTS (SELECT 1 FROM chat_channels agent_chat \
                         WHERE agent_chat.workspace_id = t.workspace_id \
                           AND agent_chat.channel_id = t.channel_id \
                           AND agent_chat.kind = 'agent')) \
                     ORDER BY latest.created_at_ms DESC, latest.message_id DESC LIMIT ?5",
                    own = by_requester("latest", "?8", "?9"),
                    own_late = by_requester("lm", "?8", "?9")
                ))
                .map_err(DomainError::sql_corrupt)?;
            let rows = stmt
                .query_map(
                    params![
                        workspace_id,
                        has_after,
                        after_created_at_ms,
                        after_message_id,
                        limit,
                        place,
                        skips_agent_chats,
                        requesters,
                        i64::from(unattributed_counts)
                    ],
                    |row| {
                        let thread = map_thread_row(row)?;
                        let latest_created_at_ms = row.get(12)?;
                        let latest_message_id = row.get(13)?;
                        let last_read_created_at_ms = row.get(14)?;
                        let last_read_message_id = row.get(15)?;
                        Ok(thread.map(|thread| AgentUnreadThreadRow {
                            thread,
                            last_read_created_at_ms,
                            last_read_message_id,
                            latest_created_at_ms,
                            latest_message_id,
                        }))
                    },
                )
                .map_err(DomainError::sql_corrupt)?;
            collect(rows)
        })
    }

    /// A keyset page of a thread's messages, oldest first, with a `limit + 1`
    /// probe cursor over `message_order` (`versions-list-moments` discipline
    /// applied to chat). `after_message_order` continues a prior page. `limit` is
    /// clamped to [`MAX_MESSAGE_PAGE`] so a single call can never load an entire
    /// channel; the cursor pages the rest.
    pub fn list_messages(
        &self,
        workspace_id: &str,
        thread_id: &str,
        limit: i64,
        after_message_order: Option<i64>,
    ) -> Result<ChatMessagePage, DomainError> {
        if limit <= 0 {
            return Err(DomainError::chat(
                "invalid-read-cursor",
                "limit must be positive",
            ));
        }
        let limit = limit.min(MAX_MESSAGE_PAGE);
        self.store.read_with(|conn| {
            // Fail closed on an unknown thread (or one in another workspace) so a
            // bad coordinate is not indistinguishable from an empty real thread —
            // matching the write paths' `require_thread`.
            require_thread(conn, workspace_id, thread_id)?;
            let probe = limit.saturating_add(1);
            let after = after_message_order.unwrap_or(-1);
            let mut stmt = conn
                .prepare_cached(
                    "SELECT workspace_id, thread_id, message_order, message_id, author_kind, \
                     author_display_name, author_user_id, parent_message_id, origin, body, created_at_ms, author_owner_display_name, \
                     automation_id, chain_depth, author_actor_key, link_grant_id, link_principal_id, author_agent_id, author_reported, agent_connection_id, work, deleted_at_ms \
                     FROM chat_messages WHERE workspace_id = ?1 AND thread_id = ?2 \
                       AND message_order > ?3 ORDER BY message_order ASC LIMIT ?4",
                )
                .map_err(DomainError::sql_corrupt)?;
            let rows = stmt
                .query_map(params![workspace_id, thread_id, after, probe], map_message_row)
                .map_err(DomainError::sql_corrupt)?;
            let mut messages: Vec<ChatMessage> = collect(rows)?;
            hydrate_attachments_for_messages(conn, workspace_id, &mut messages)?;
            let next = if messages.len() as i64 > limit {
                messages.truncate(limit as usize);
                messages.last().map(|m| m.message_order)
            } else {
                None
            };
            let message_ids: Vec<String> =
                messages.iter().map(|message| message.message_id.clone()).collect();
            let agent_requests =
                stream::agent_requests_for_messages(conn, workspace_id, &message_ids)?;
            Ok(ChatMessagePage {
                messages,
                next_after_message_order: next,
                agent_requests,
            })
        })
    }

    /// The receiver-local content revision for one conversation. Rows are
    /// lazy, so a conversation that has not been bumped reads as revision zero.
    pub fn conversation_revision(
        &self,
        workspace_id: &str,
        thread_id: &str,
    ) -> Result<i64, DomainError> {
        self.store
            .read_with(|conn| chat_conversation_revision(conn, workspace_id, thread_id))
    }

    /// Mark a thread read up to `up_to_sequence` (`markThreadRead`). The local
    /// cursor takes an optional CAS against `expected_revision`, is monotonic
    /// (never moves backwards), is clamped to the thread's real message count,
    /// and repairs a tampered OVER-COUNT cursor in place (revision unchanged on
    /// a repair). Fails closed with `read-state-revision-mismatch` on a stale
    /// CAS. On a copy that shows an account's read places, the account mark
    /// also moves forward to the coordinate that keeps the first
    /// `up_to_sequence` messages read, late messages among them are read, and
    /// the answer's `last_read_sequence` is the account's place. It journals `chat.thread.read.set` only when
    /// `replication_owner_user_id` names that account.
    pub fn mark_thread_read(
        &mut self,
        input: &MarkThreadRead,
        faults: &dyn FaultInjector,
    ) -> Result<ChatThreadReadState, DomainError> {
        let up_to = normalize_read_sequence(input.up_to_sequence)?;
        let expected_revision = input.expected_revision;
        let now_ms = input.now_ms;
        if let Some(rev) = expected_revision
            && rev < 0
        {
            return Err(DomainError::chat(
                "invalid-read-cursor",
                "Expected read-state revision must be a non-negative integer.",
            ));
        }
        let replication_owner_user_id = input
            .replication_owner_user_id
            .as_deref()
            .map(|owner| normalize_feed_identity(owner, "Replication read account"))
            .transpose()?;
        let ws = input.workspace_id.clone();
        let tid = input.thread_id.clone();
        let outcome = self.write_with_pending_chat_replay(&ws, faults, |tx| {
            require_thread(tx, &ws, &tid)?;
            let mut state = advance_read_cursor(tx, &ws, &tid, up_to, now_ms, expected_revision)?;
            if let Some(account) = account_read_scope_for_thread(tx, &ws, &tid)? {
                let target = conservative_read_coordinate(tx, &ws, &tid, up_to)?;
                let journal = replication_owner_user_id.as_deref() == Some(account.as_str());
                let cover = LateCover::Arrived(up_to);
                advance_account_thread_read(
                    tx, &ws, &account, &tid, target, cover, now_ms, journal,
                )?;
                state.last_read_sequence = account_thread_position(tx, &ws, &account, &tid)?.0;
            }
            Ok(state)
        })?;
        committed(outcome)
    }

    /// Move the account's mark in one thread forward to a message in it, at
    /// the message's own coordinate, as a phone that showed that message asks
    /// through a server copy. Late messages at or before it are read. The
    /// local count stays. On a copy that shows no
    /// account's read places, and for a joined Group's thread, nothing moves.
    /// It journals `chat.thread.read.set` only when
    /// `replication_owner_user_id` names that account. A message outside the
    /// thread fails with `message-not-found`.
    pub fn mark_account_thread_read(
        &mut self,
        input: &MarkAccountThreadRead,
        faults: &dyn FaultInjector,
    ) -> Result<ChatThreadReadState, DomainError> {
        let replication_owner_user_id = input
            .replication_owner_user_id
            .as_deref()
            .map(|owner| normalize_feed_identity(owner, "Replication read account"))
            .transpose()?;
        let ws = input.workspace_id.clone();
        let tid = input.thread_id.clone();
        let mid = input.message_id.clone();
        let now_ms = input.now_ms;
        let outcome = self.write_with_pending_chat_replay(&ws, faults, |tx| {
            require_thread(tx, &ws, &tid)?;
            let created_at_ms: Option<i64> = tx
                .query_row(
                    "SELECT created_at_ms FROM chat_messages \
                     WHERE workspace_id = ?1 AND thread_id = ?2 AND message_id = ?3",
                    params![ws, tid, mid],
                    |row| row.get(0),
                )
                .optional()
                .map_err(DomainError::sql_corrupt)?;
            let Some(created_at_ms) = created_at_ms else {
                return Err(DomainError::chat(
                    "message-not-found",
                    "Chat message was not found.",
                ));
            };
            let mut state = read_state_for_thread(tx, &ws, &tid)?;
            if let Some(account) = account_read_scope_for_thread(tx, &ws, &tid)? {
                let journal = replication_owner_user_id.as_deref() == Some(account.as_str());
                advance_account_thread_read(
                    tx,
                    &ws,
                    &account,
                    &tid,
                    Some((created_at_ms, mid.clone())),
                    LateCover::Through(created_at_ms, &mid),
                    now_ms,
                    journal,
                )?;
                state.last_read_sequence = account_thread_position(tx, &ws, &account, &tid)?.0;
            }
            Ok(state)
        })?;
        committed(outcome)
    }

    /// The current read state for a thread (`readStateForThread`), defaulting to
    /// `(0, 0, 0)` when no row exists. On a copy that shows an account's read
    /// places, `last_read_sequence` is the account's place.
    pub fn read_state(
        &self,
        workspace_id: &str,
        thread_id: &str,
    ) -> Result<ChatThreadReadState, DomainError> {
        self.store.read_with(|conn| {
            let mut state = read_state_for_thread(conn, workspace_id, thread_id)?;
            if let Some(account) = account_read_scope_for_thread(conn, workspace_id, thread_id)? {
                state.last_read_sequence =
                    account_thread_position(conn, workspace_id, &account, thread_id)?.0;
            }
            Ok(state)
        })
    }

    /// Record the account whose read places this copy shows, once per
    /// workspace. With `seed_local`, each thread this copy read seeds that
    /// account's mark from its local count, journaled for the account's other
    /// copies, and merged with any mark already there by the later coordinate.
    /// The seed keeps every locally unread message unread. A server copy has
    /// no person reading on it and passes `seed_local = false`. The record and
    /// the seed commit together. Answers whether this call recorded it.
    pub fn seed_account_reads(
        &mut self,
        workspace_id: &str,
        account_user_id: &str,
        seed_local: bool,
        now_ms: i64,
        faults: &dyn FaultInjector,
    ) -> Result<bool, DomainError> {
        let account = normalize_feed_identity(account_user_id, "Read account")?;
        let ws = workspace_id.to_owned();
        let outcome = self.write_with_pending_chat_replay(&ws, faults, |tx| {
            if account_read_scope(tx, &ws)?.is_some() {
                return Ok(false);
            }
            if seed_local {
                let read: Vec<(String, i64)> = {
                    let mut stmt = tx
                        .prepare(
                            "SELECT r.thread_id, r.last_read_sequence FROM chat_thread_read_state r \
                             JOIN chat_threads t \
                               ON t.workspace_id = r.workspace_id AND t.thread_id = r.thread_id \
                             WHERE r.workspace_id = ?1 AND r.last_read_sequence > 0 \
                               AND NOT EXISTS(SELECT 1 FROM chat_channel_wire_ids jw \
                                 JOIN chat_joined_channels jc \
                                   ON jc.workspace_id = jw.workspace_id AND jc.wire_id = jw.wire_id \
                                 WHERE jw.workspace_id = t.workspace_id \
                                   AND jw.channel_id = t.channel_id) \
                             ORDER BY r.thread_id",
                        )
                        .map_err(DomainError::sql_corrupt)?;
                    let rows = stmt
                        .query_map(params![ws], |row| Ok((row.get(0)?, row.get(1)?)))
                        .map_err(DomainError::sql_corrupt)?;
                    rows.collect::<Result<Vec<_>, _>>()
                        .map_err(DomainError::sql_corrupt)?
                };
                for (thread_id, read_count) in read {
                    let target = conservative_read_coordinate(tx, &ws, &thread_id, read_count)?;
                    if target.is_some() {
                        advance_account_thread_read(
                            tx,
                            &ws,
                            &account,
                            &thread_id,
                            target,
                            LateCover::Arrived(read_count),
                            now_ms,
                            true,
                        )?;
                    }
                }
            }
            tx.execute(
                "INSERT INTO chat_account_read_seeds \
                 (workspace_id, account_user_id, seeded_local, completed_at_ms) \
                 VALUES (?1, ?2, ?3, ?4)",
                params![ws, account, seed_local, now_ms],
            )
            .map_err(DomainError::sql_persist)?;
            Ok(true)
        })?;
        committed(outcome)
    }

    /// Workspace-wide human unread state for channel-less, file-linked threads.
    /// This is the CLI aggregate: absent read state coalesces to zero, and any
    /// row that cannot be represented as a JavaScript safe integer fails closed.
    pub fn list_unread_file_threads(
        &self,
        workspace_id: &str,
        after_thread_id: Option<&str>,
        limit: i64,
    ) -> Result<Vec<UnreadFileThread>, DomainError> {
        const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;

        self.store.read_with(|conn| {
            let account = account_read_scope(conn, workspace_id)?;
            // An account's place counts the messages before its earliest
            // unread one, and its unread are the messages after its mark and
            // the late ones behind it.
            // Neither count of unread counts a deleted message.
            let sql = format!(
                    "WITH file_threads AS ( \
                        SELECT t.thread_id, \
                            (SELECT COUNT(*) FROM chat_messages m \
                             WHERE m.workspace_id = t.workspace_id AND m.thread_id = t.thread_id) \
                               AS message_count, \
                            CASE WHEN ?5 IS NULL THEN \
                              COALESCE((SELECT rs.last_read_sequence FROM chat_thread_read_state rs \
                                        WHERE rs.workspace_id = t.workspace_id AND rs.thread_id = t.thread_id), 0) \
                            ELSE \
                              (SELECT COUNT(*) FROM chat_messages m \
                               WHERE m.workspace_id = t.workspace_id AND m.thread_id = t.thread_id \
                                 AND m.message_order < COALESCE({FIRST_LATE_ORDER}, \
                                   (SELECT u.message_order FROM chat_messages u \
                                    WHERE u.workspace_id = t.workspace_id AND u.thread_id = t.thread_id \
                                      AND (a.last_read_message_id IS NULL \
                                        OR (u.created_at_ms, u.message_id) \
                                           > (a.last_read_created_at_ms, a.last_read_message_id)) \
                                    ORDER BY u.created_at_ms, u.message_id LIMIT 1), \
                                   9223372036854775807)) \
                            END AS last_read_sequence, \
                            CASE WHEN ?5 IS NULL THEN NULL ELSE \
                              (SELECT COUNT(*) FROM chat_messages m \
                               WHERE m.workspace_id = t.workspace_id AND m.thread_id = t.thread_id \
                                 AND (a.last_read_message_id IS NULL \
                                   OR (m.created_at_ms, m.message_id) \
                                      > (a.last_read_created_at_ms, a.last_read_message_id))) \
                              - {deleted_by_mark} + {LATE_UNREAD_COUNT} \
                            END AS account_unread, \
                            CASE WHEN ?5 IS NULL THEN {deleted_by_count} ELSE 0 END AS deleted_unread \
                        FROM chat_threads t \
                        LEFT JOIN chat_thread_read_state r \
                          ON r.workspace_id = t.workspace_id AND r.thread_id = t.thread_id \
                        LEFT JOIN chat_account_thread_read_state a \
                          ON a.workspace_id = t.workspace_id AND a.account_user_id = ?5 \
                         AND a.thread_id = t.thread_id \
                        WHERE t.workspace_id = ?1 \
                          AND t.channel_id IS NULL \
                          AND t.linked_object_id IS NOT NULL \
                          AND (?2 IS NULL OR t.thread_id > ?2) \
                    ) \
                    SELECT thread_id, message_count, last_read_sequence \
                    FROM file_threads \
                    WHERE (account_unread IS NULL \
                           AND message_count - MIN(last_read_sequence, message_count) > deleted_unread) \
                       OR account_unread > 0 \
                       OR thread_id = '' \
                       OR message_count < 0 OR message_count > ?4 \
                       OR last_read_sequence < 0 OR last_read_sequence > ?4 \
                    ORDER BY thread_id \
                    LIMIT ?3",
                deleted_by_count = deleted_unread_by_count("COALESCE(r.last_read_sequence, 0)"),
                deleted_by_mark = deleted_unread_by_mark(),
            );
            let mut statement = conn
                .prepare_cached(&sql)
                .map_err(DomainError::sql_corrupt)?;
            let rows = statement
                .query_map(
                    params![workspace_id, after_thread_id, limit, MAX_SAFE_INTEGER, account],
                    |row| {
                    Ok(UnreadFileThread {
                        thread_id: row.get(0)?,
                        message_count: row.get(1)?,
                        last_read_sequence: row.get(2)?,
                    })
                    },
                )
                .map_err(DomainError::sql_corrupt)?;
            let rows = rows
                .collect::<Result<Vec<_>, _>>()
                .map_err(DomainError::sql_corrupt)?;
            let mut unread = Vec::new();
            for row in rows {
                if row.thread_id.is_empty()
                    || !(0..=MAX_SAFE_INTEGER).contains(&row.message_count)
                    || !(0..=MAX_SAFE_INTEGER).contains(&row.last_read_sequence)
                {
                    return Err(DomainError::chat(
                        "state-corrupt",
                        "Chat store contains invalid read state.",
                    ));
                }
                unread.push(row);
            }
            Ok(unread)
        })
    }

    /// LWW-upsert a follow register (`setFollow`). Relay journaling is gated on
    /// a verified replication owner matching the local feed owner.
    /// The winner is decided by `(updated_at_ms, unfollowed>following,
    /// origin_id, origin_seq)` — commutative, mirroring the replicated apply
    /// arm. Local LWW origins are derived in this write transaction and are
    /// never accepted from an RPC caller.
    pub fn set_follow(
        &mut self,
        input: &SetFollow,
        faults: &dyn FaultInjector,
    ) -> Result<ChatFollow, DomainError> {
        let owner_user_id = normalize_feed_identity(&input.owner_user_id, "Feed owner")?;
        let replication_owner_user_id = input
            .replication_owner_user_id
            .as_deref()
            .map(|owner| normalize_feed_identity(owner, "Replication feed owner"))
            .transpose()?;
        if let Some(replication_owner_user_id) = &replication_owner_user_id
            && replication_owner_user_id != &owner_user_id
        {
            return Err(DomainError::chat(
                "invalid-follow-target",
                "Replication feed owner must match the local feed owner.",
            ));
        }
        let target_id = normalize_feed_identity(&input.target_id, "Follow target")?;
        let mut input = input.clone();
        input.owner_user_id = owner_user_id;
        input.replication_owner_user_id = replication_owner_user_id;
        input.target_id = target_id;
        // This boundary wrapper is set_follow's only pending-replay cover:
        // insert_local_replication_op and journal persist logs but do not replay.
        let outcome = self.write_with_pending_chat_replay(&input.workspace_id, faults, |tx| {
            validate_follow_target(tx, &input.workspace_id, input.target_kind, &input.target_id)?;
            let prior_at_ms: Option<i64> = tx
                .query_row(
                    "SELECT updated_at_ms FROM chat_follows \
                     WHERE workspace_id = ?1 AND owner_user_id = ?2 \
                       AND target_kind = ?3 AND target_id = ?4",
                    params![
                        input.workspace_id,
                        input.owner_user_id,
                        input.target_kind.as_str(),
                        input.target_id
                    ],
                    |row| row.get(0),
                )
                .optional()
                .map_err(DomainError::sql_corrupt)?;
            let at_ms = input
                .now_ms
                .max(prior_at_ms.map_or(0, |prior| prior.saturating_add(1)));
            let (origin_id, origin_seq) =
                local_replication_coordinate(tx, &input.workspace_id, at_ms)?;
            upsert_follow_lww(tx, &input, at_ms, &origin_id, origin_seq)?;
            let payload = serde_json::json!({
                "ownerUserId": input.owner_user_id,
                "targetKind": input.target_kind.as_str(),
                "targetId": input.target_id,
                "state": input.state.as_str(),
                "atMs": at_ms,
            });
            if input.replication_owner_user_id.is_some() {
                insert_local_replication_op(
                    tx,
                    &input.workspace_id,
                    &origin_id,
                    origin_seq,
                    "chat.follow.set",
                    &payload,
                    at_ms,
                )?;
            }
            require_follow(
                tx,
                &input.workspace_id,
                &input.owner_user_id,
                input.target_kind,
                &input.target_id,
            )
        })?;
        committed(outcome)?;
        // Post-commit read-back is race-free only because this store holds
        // &mut EngineStore over the connection: no in-process writer can
        // interleave between the commit and this read. A second process on
        // the same file would break that assumption — fold the read into the
        // boundary-replay closure if multi-writer access ever arrives.
        self.store.read_with(|conn| {
            require_follow(
                conn,
                &input.workspace_id,
                &input.owner_user_id,
                input.target_kind,
                &input.target_id,
            )
        })
    }

    /// List a follow owner's active (following) registers, ordered by
    /// `(target_kind, target_id)` (`listFollows`).
    pub fn list_follows(
        &self,
        workspace_id: &str,
        owner_user_id: &str,
        state: Option<&str>,
    ) -> Result<Vec<ChatFollow>, DomainError> {
        self.list_follows_page(workspace_id, owner_user_id, state, None, MAX_LIST_ROWS)
    }

    /// Read one bounded follow page after an exclusive target coordinate.
    pub fn list_follows_page(
        &self,
        workspace_id: &str,
        owner_user_id: &str,
        state: Option<&str>,
        after: Option<(FollowTargetKind, &str)>,
        limit: i64,
    ) -> Result<Vec<ChatFollow>, DomainError> {
        if !(1..=MAX_LIST_ROWS).contains(&limit) {
            return Err(DomainError::chat(
                "invalid-parameters",
                "Page limit is invalid.",
            ));
        }
        // The write path stores trimmed owners: a padded lookup must resolve
        // the same identity or the caller sees a silently empty list.
        let owner_user_id = normalize_feed_identity(owner_user_id, "follow owner")?;
        let owner_user_id = owner_user_id.as_str();
        // Oracle `listFollows`: an omitted state returns all rows — unfollow
        // tombstones included, which reseeding flows inspect — and a present
        // state must be one of the two follow states.
        if let Some(state) = state
            && state != "following"
            && state != "unfollowed"
        {
            return Err(DomainError::chat(
                "invalid-follow-target",
                "Follow state is invalid.",
            ));
        }
        self.store.read_with(|conn| {
            let mut stmt = conn
                .prepare_cached(
                    "SELECT owner_user_id, target_kind, target_id, state, updated_at_ms, \
                     origin_id, origin_seq FROM chat_follows \
                     WHERE workspace_id = ?1 AND owner_user_id = ?2 \
                       AND (?3 IS NULL OR state = ?3) \
                       AND (target_kind, target_id) > (?4, ?5) \
                     ORDER BY target_kind, target_id LIMIT ?6",
                )
                .map_err(DomainError::sql_corrupt)?;
            let rows = stmt
                .query_map(
                    params![
                        workspace_id,
                        owner_user_id,
                        state,
                        after.map_or("", |value| value.0.as_str()),
                        after.map_or("", |value| value.1),
                        limit
                    ],
                    map_follow_row,
                )
                .map_err(DomainError::sql_corrupt)?;
            collect(rows)
        })
    }

    /// Seed follows for every concrete non-DM channel wire identity. These
    /// receiver-private seed cells are insert-ignore and intentionally emit no
    /// replication journal entry.
    pub fn ensure_default_channel_follows(
        &mut self,
        workspace_id: &str,
        owner_user_id: &str,
        faults: &dyn FaultInjector,
    ) -> Result<(), DomainError> {
        let workspace_id = workspace_id.to_owned();
        let owner_user_id = normalize_feed_identity(owner_user_id, "Feed owner")?;
        let outcome = self.write_with_pending_chat_replay(&workspace_id, faults, |tx| {
            tx.execute(
                "INSERT OR IGNORE INTO chat_follows \
                 (workspace_id, owner_user_id, target_kind, target_id, state, \
                  updated_at_ms, origin_id, origin_seq) \
                 SELECT DISTINCT ?1, ?2, 'channel', w.wire_id, 'following', 0, 'seed', 0 \
                 FROM chat_channels c JOIN chat_channel_wire_ids w \
                   ON w.workspace_id = c.workspace_id AND w.channel_id = c.channel_id \
                 WHERE c.workspace_id = ?1 AND c.kind <> 'dm' \
                   AND NOT EXISTS (SELECT 1 FROM chat_channel_placeholders p \
                     WHERE p.workspace_id = c.workspace_id AND p.channel_id = c.channel_id)",
                params![workspace_id, owner_user_id],
            )
            .map_err(DomainError::sql_persist)?;
            Ok::<_, DomainError>(())
        })?;
        committed(outcome)
    }

    /// Monotonic message-coordinate CAS for one reader's place in a thread.
    /// A person's message the place passes without the reader having seen it
    /// stays unread. `last_arrived_message_id` names the last message to
    /// arrive among those the reader was shown, and everything up to it is
    /// read; without it, only the named message is.
    #[allow(clippy::too_many_arguments)]
    pub fn mark_thread_read_by_agent(
        &mut self,
        workspace_id: &str,
        reader: &AgentReader,
        thread_id: &str,
        up_to_created_at_ms: i64,
        up_to_message_id: &str,
        last_arrived_message_id: Option<&str>,
        expected_revision: Option<i64>,
        now_ms: i64,
        faults: &dyn FaultInjector,
    ) -> Result<ChatAgentReadState, DomainError> {
        if !persisted_safe_integer(up_to_created_at_ms) || up_to_message_id.is_empty() {
            return Err(DomainError::chat(
                "invalid-read-cursor",
                "Agent read cursor is invalid.",
            ));
        }
        if expected_revision.is_some_and(|revision| !persisted_nonnegative_safe(revision)) {
            return Err(DomainError::chat(
                "invalid-read-cursor",
                "Expected read-state revision is invalid.",
            ));
        }
        let reader = reader.clone().normalized()?;
        let workspace_id = workspace_id.to_owned();
        let thread_id = thread_id.to_owned();
        let up_to_message_id = up_to_message_id.to_owned();
        let run_id = match &reader {
            AgentReader::Run { run_id } => Some(run_id.clone()),
            AgentReader::Unnamed { .. } | AgentReader::Connected { .. } => None,
        };
        let outcome = self.write_with_pending_chat_replay(&workspace_id, faults, |tx| {
            let reader = agent_reader(tx, &workspace_id, &reader)?;
            let read_late = || {
                late::read_late_messages_by_agent(
                    tx,
                    &workspace_id,
                    &reader,
                    &thread_id,
                    &up_to_message_id,
                    last_arrived_message_id,
                    run_id.as_deref(),
                )
            };
            require_thread(tx, &workspace_id, &thread_id)?;
            let current = agent_read_state_for_thread(tx, &workspace_id, &reader, &thread_id)?;
            if expected_revision.is_some_and(|revision| revision != current.revision) {
                return Err(DomainError::chat(
                    "read-state-revision-mismatch",
                    "Agent read-state revision is stale.",
                ));
            }
            let latest: Option<(i64, String)> = tx
                .query_row(
                    "SELECT created_at_ms, message_id FROM chat_messages \
                     WHERE workspace_id = ?1 AND thread_id = ?2 \
                     ORDER BY created_at_ms DESC, message_id DESC LIMIT 1",
                    params![workspace_id, thread_id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .optional()
                .map_err(DomainError::sql_corrupt)?;
            let Some(latest) = latest else {
                return Ok::<_, DomainError>(current);
            };
            let requested = (up_to_created_at_ms, up_to_message_id.clone());
            let target = if requested > latest {
                latest
            } else {
                requested
            };
            let current_coordinate = (
                current.last_read_created_at_ms,
                current.last_read_message_id.clone(),
            );
            // Oracle parity (linkedChatStore.ts:3101-3109): no-op when the
            // clamped target is at or below the current cursor — a fresh cursor
            // is the (0, "") floor, so a negative-timestamp latest leaves the
            // thread unread-but-unmarkable exactly like the oracle (the daemon
            // does not advance onto a negative coordinate the oracle refuses).
            if target <= current_coordinate {
                read_late()?;
                return Ok(current);
            }
            late::keep_passed_messages_for_agent(
                tx,
                &workspace_id,
                &reader,
                &thread_id,
                (current_coordinate.0, &current_coordinate.1),
                (target.0, &target.1),
            )?;
            read_late()?;
            let revision = current
                .revision
                .checked_add(1)
                .ok_or_else(dispatch_corrupt)?;
            tx.execute(
                "INSERT INTO chat_agent_read_state \
                 (workspace_id, agent_id, thread_id, last_read_created_at_ms, \
                  last_read_message_id, revision, updated_at_ms) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7) \
                 ON CONFLICT(workspace_id, agent_id, thread_id) DO UPDATE SET \
                   last_read_created_at_ms = excluded.last_read_created_at_ms, \
                   last_read_message_id = excluded.last_read_message_id, \
                   revision = excluded.revision, updated_at_ms = excluded.updated_at_ms",
                params![
                    workspace_id,
                    reader,
                    thread_id,
                    target.0,
                    target.1,
                    revision,
                    now_ms
                ],
            )
            .map_err(DomainError::sql_persist)?;
            Ok(ChatAgentReadState {
                workspace_id: workspace_id.clone(),
                thread_id: thread_id.clone(),
                last_read_created_at_ms: target.0,
                last_read_message_id: target.1,
                revision,
                updated_at_ms: now_ms,
            })
        })?;
        committed(outcome)
    }

    /// LWW-upsert the feed read state (`markPersonalFeedSeen`). Journals
    /// `chat.feed.read.set`.
    pub fn mark_feed_seen(
        &mut self,
        workspace_id: &str,
        owner_user_id: &str,
        replication_owner_user_id: Option<&str>,
        head_cursor: &str,
        now_ms: i64,
        faults: &dyn FaultInjector,
    ) -> Result<ChatFeedReadState, DomainError> {
        let owner_user_id = normalize_feed_identity(owner_user_id, "Feed owner")?;
        let replication_owner_user_id = replication_owner_user_id
            .map(|owner| normalize_feed_identity(owner, "Replication feed owner"))
            .transpose()?;
        if let Some(replication_owner_user_id) = &replication_owner_user_id
            && replication_owner_user_id != &owner_user_id
        {
            return Err(DomainError::chat(
                "invalid-follow-target",
                "Replication feed owner must match the local feed owner.",
            ));
        }
        let cursor = decode_feed_cursor(head_cursor)?;
        let ws = workspace_id.to_owned();
        let owner = owner_user_id;
        let msg = cursor.message_id;
        let last_seen_created_at_ms = cursor.created_at_ms;
        let outcome = self.write_with_pending_chat_replay(&ws, faults, |tx| {
            // Receiver-private read state must not be advanced past a coordinate
            // the owner cannot actually see: prove the (created_at_ms, message_id)
            // names a currently-visible feed item under the same predicate before
            // persisting (`markPersonalFeedSeen`), else a caller could mark
            // arbitrary future/DM/unfollowed messages as seen.
            if !feed_coordinate_visible(tx, &ws, &owner, last_seen_created_at_ms, &msg)? {
                return Err(DomainError::chat(
                    "invalid-follow-target",
                    "Feed cursor is stale or no longer visible.",
                ));
            }
            let current_updated_at_ms: Option<i64> = tx
                .query_row(
                    "SELECT updated_at_ms FROM chat_feed_read_state \
                     WHERE workspace_id = ?1 AND owner_user_id = ?2",
                    params![ws, owner],
                    |row| row.get(0),
                )
                .optional()
                .map_err(DomainError::sql_corrupt)?;
            let at_ms = now_ms.max(
                current_updated_at_ms.map_or(0, |current| current.saturating_add(1)),
            );
            let (origin_id, origin_seq) = local_replication_coordinate(tx, &ws, at_ms)?;
            tx.execute(
                "INSERT INTO chat_feed_read_state \
                 (workspace_id, owner_user_id, last_seen_created_at_ms, last_seen_message_id, \
                  updated_at_ms, origin_id, origin_seq) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7) \
                 ON CONFLICT(workspace_id, owner_user_id) DO UPDATE SET \
                   last_seen_created_at_ms = excluded.last_seen_created_at_ms, \
                   last_seen_message_id = excluded.last_seen_message_id, \
                   updated_at_ms = excluded.updated_at_ms, \
                   origin_id = excluded.origin_id, origin_seq = excluded.origin_seq \
                 WHERE excluded.last_seen_created_at_ms > chat_feed_read_state.last_seen_created_at_ms \
                    OR (excluded.last_seen_created_at_ms = chat_feed_read_state.last_seen_created_at_ms \
                        AND excluded.last_seen_message_id > chat_feed_read_state.last_seen_message_id) \
                    OR (excluded.last_seen_created_at_ms = chat_feed_read_state.last_seen_created_at_ms \
                        AND excluded.last_seen_message_id = chat_feed_read_state.last_seen_message_id \
                        AND (excluded.updated_at_ms > chat_feed_read_state.updated_at_ms \
                          OR (excluded.updated_at_ms = chat_feed_read_state.updated_at_ms \
                              AND (excluded.origin_id > chat_feed_read_state.origin_id \
                                OR (excluded.origin_id = chat_feed_read_state.origin_id \
                                    AND excluded.origin_seq > chat_feed_read_state.origin_seq)))))",
                params![ws, owner, last_seen_created_at_ms, msg, at_ms, origin_id, origin_seq],
            )
            .map_err(DomainError::sql_persist)?;
            if replication_owner_user_id.is_some() {
                let mut payload = serde_json::json!({
                    "ownerUserId": owner,
                    "lastSeenCreatedAtMs": last_seen_created_at_ms,
                    "lastSeenMessageId": msg,
                    "atMs": at_ms,
                });
                payload[OWNER_PRIVATE_MARKER] = serde_json::Value::from(owner.as_str());
                insert_local_replication_op(
                    tx,
                    &ws,
                    &origin_id,
                    origin_seq,
                    "chat.feed.read.set",
                    &payload,
                    at_ms,
                )?;
            }
            require_feed_read_state(tx, &ws, &owner)
        })?;
        committed(outcome)
    }

    /// A cursor-paged, cross-thread personal feed (`listPersonalFeed`), newest
    /// first, gated by the exact TS visibility predicate (DM/placeholder hidden;
    /// author/thread/channel follows). The cursor is unpadded base64url
    /// ([`encode_feed_cursor`]); a bad cursor fails closed as
    /// `invalid-follow-target`. Returns fully hydrated feed items while retaining
    /// the visibility query's coordinates for cursor semantics.
    pub fn list_personal_feed(
        &self,
        workspace_id: &str,
        owner_user_id: &str,
        limit: Option<i64>,
        cursor: Option<&str>,
    ) -> Result<ChatFeedPage, DomainError> {
        let owner_user_id = normalize_feed_identity(owner_user_id, "Feed owner")?;
        let limit = limit.unwrap_or(FEED_LIMIT_DEFAULT);
        if !(1..=FEED_LIMIT_MAX).contains(&limit) {
            return Err(DomainError::chat(
                "invalid-follow-target",
                "Feed page limit is invalid.",
            ));
        }
        let decoded = match cursor {
            None => None,
            Some(c) => Some(decode_feed_cursor(c)?),
        };
        self.store.read_with(|conn| {
            let probe = limit.saturating_add(1);
            let (after_created, after_msg) = match &decoded {
                Some(v) => (v.created_at_ms, v.message_id.clone()),
                None => (i64::MAX, String::new()),
            };
            let has_cursor = decoded.is_some() as i64;
            let mut stmt = conn
                .prepare_cached(PERSONAL_FEED_SQL)
                .map_err(DomainError::sql_corrupt)?;
            let rows = stmt
                .query_map(
                    params![
                        workspace_id,
                        owner_user_id,
                        has_cursor,
                        after_created,
                        after_msg,
                        probe
                    ],
                    |row| {
                        Ok(FeedCandidate {
                            message_id: row.get(0)?,
                            thread_id: row.get(1)?,
                            created_at_ms: row.get(2)?,
                        })
                    },
                )
                .map_err(DomainError::sql_corrupt)?;
            let mut candidates: Vec<FeedCandidate> = Vec::new();
            for row in rows {
                candidates.push(row.map_err(DomainError::sql_corrupt)?);
            }
            drop(stmt);
            let next_cursor = if candidates.len() as i64 > limit {
                candidates.truncate(limit as usize);
                candidates.last().map(|last| {
                    encode_feed_cursor(&FeedCursorValue {
                        created_at_ms: last.created_at_ms,
                        message_id: last.message_id.clone(),
                    })
                })
            } else {
                None
            };
            let candidate_message_ids: Vec<String> = candidates
                .iter()
                .map(|candidate| candidate.message_id.clone())
                .collect();
            let mut reactions_by_message_id =
                active_reactions_for_messages(conn, workspace_id, &candidate_message_ids)?;
            let mut items = Vec::with_capacity(candidates.len());
            for candidate in candidates {
                let message = require_message_row(conn, workspace_id, &candidate.message_id)?;
                if message.thread_id != candidate.thread_id
                    || message.created_at_ms != candidate.created_at_ms
                {
                    return Err(DomainError::StateCorrupt {
                        reason: "personal feed candidate changed during hydration",
                    });
                }
                let thread = require_thread(conn, workspace_id, &message.thread_id)?;
                let channel = match &thread.channel_id {
                    Some(channel_id) => Some(require_channel(conn, workspace_id, channel_id)?),
                    None => None,
                };
                if channel
                    .as_ref()
                    .is_some_and(|channel| channel.kind == ChatChannelKind::Dm)
                {
                    return Err(DomainError::StateCorrupt {
                        reason: "personal feed hydrated a DM channel",
                    });
                }
                let opening_message =
                    first_message_for_thread(conn, workspace_id, &thread.thread_id)?;
                let is_opening = opening_message
                    .as_ref()
                    .is_some_and(|opening| opening.message_id == message.message_id);
                let opening_message =
                    opening_message.filter(|opening| opening.message_id != message.message_id);
                let parent_message = match &message.parent_message_id {
                    Some(parent_message_id) => {
                        let parent = message_by_id(conn, workspace_id, parent_message_id)?;
                        if parent
                            .as_ref()
                            .is_some_and(|parent| parent.thread_id != thread.thread_id)
                        {
                            return Err(DomainError::StateCorrupt {
                                reason: "personal feed parent belongs to another thread",
                            });
                        }
                        parent
                    }
                    None => None,
                };
                let mut matched_by = Vec::new();
                // An automation and a link holder have no account to follow,
                // so only their Group or thread follows can match them.
                let author_kind = match message.author_kind {
                    ChatActorKind::Agent => Some(FollowTargetKind::Agent),
                    ChatActorKind::Human => Some(FollowTargetKind::Person),
                    ChatActorKind::Automation | ChatActorKind::Link => None,
                };
                if let (Some(author_user_id), Some(kind)) = (&message.author_user_id, author_kind)
                    && active_follow_exists(
                        conn,
                        workspace_id,
                        &owner_user_id,
                        kind,
                        author_user_id,
                    )?
                {
                    matched_by.push(kind);
                }
                if active_follow_exists(
                    conn,
                    workspace_id,
                    &owner_user_id,
                    FollowTargetKind::Thread,
                    &thread.thread_id,
                )? {
                    matched_by.push(FollowTargetKind::Thread);
                }
                if is_opening
                    && let Some(channel) = &channel
                    && let Some(wire_id) =
                        wire_id_for_channel_id(conn, workspace_id, &channel.channel_id)?
                    && active_follow_exists(
                        conn,
                        workspace_id,
                        &owner_user_id,
                        FollowTargetKind::Channel,
                        &wire_id,
                    )?
                {
                    matched_by.push(FollowTargetKind::Channel);
                }
                items.push(ChatFeedItem {
                    reactions: reactions_by_message_id
                        .remove(&message.message_id)
                        .unwrap_or_default(),
                    message,
                    thread,
                    channel,
                    parent_message,
                    opening_message,
                    matched_by,
                });
            }
            hydrate_attachments_for_messages(
                conn,
                workspace_id,
                items.iter_mut().flat_map(|item| {
                    std::iter::once(&mut item.message)
                        .chain(item.opening_message.as_mut())
                        .chain(item.parent_message.as_mut())
                }),
            )?;
            let head = conn
                .query_row(
                    PERSONAL_FEED_SQL,
                    params![workspace_id, owner_user_id, 0, i64::MAX, "", 1],
                    |row| {
                        Ok(FeedCursorValue {
                            message_id: row.get(0)?,
                            created_at_ms: row.get(2)?,
                        })
                    },
                )
                .optional()
                .map_err(DomainError::sql_corrupt)?;
            let head_cursor = head.as_ref().map(encode_feed_cursor);
            let read_state = conn
                .query_row(
                    "SELECT workspace_id, owner_user_id, last_seen_created_at_ms, \
                            last_seen_message_id, updated_at_ms \
                     FROM chat_feed_read_state \
                     WHERE workspace_id = ?1 AND owner_user_id = ?2",
                    params![workspace_id, owner_user_id],
                    |row| {
                        Ok(ChatFeedReadState {
                            workspace_id: row.get(0)?,
                            owner_user_id: row.get(1)?,
                            last_seen_created_at_ms: row.get(2)?,
                            last_seen_message_id: row.get(3)?,
                            updated_at_ms: row.get(4)?,
                        })
                    },
                )
                .optional()
                .map_err(DomainError::sql_corrupt)?;
            Ok(ChatFeedPage {
                items,
                next_cursor,
                head_cursor,
                read_state,
            })
        })
    }

    /// Save (upsert) a workspace-backed bookmark keyed by `(owner, target)` and
    /// queue a projection generation (`saveBookmark`). A new bookmark seeds an
    /// outbox row at generation 1 (`pending`); an existing bookmark bumps the
    /// generation-CAS token so a stale worker cannot mark it ready.
    pub fn save_bookmark(
        &mut self,
        input: &SaveBookmark,
        faults: &dyn FaultInjector,
    ) -> Result<ChatBookmark, DomainError> {
        let owner_user_id = normalize_feed_identity(&input.owner_user_id, "Bookmark owner")?;
        let target_id = normalize_feed_identity(&input.target_id, "Bookmark target")?;
        // The destination is a user-write path a projection worker later
        // materializes, so it must clear the CANONICAL Check-A floor
        // (`normalizePathHint` → `validateUserWritePath`): iterative percent
        // decoding (%25/%2e/%2f/%5c until stable), absolute/traversal
        // rejection, and the full reserved/ignored set — and the NORMALIZED
        // form is what persists, exactly like the oracle stores
        // `result.normalized`. A weaker floor here would let a disguised path
        // like `%2e%2e/outside.md` ride into `chat_bookmarks`/outbox that the
        // TS projection writer then refuses, wedging the bookmark.
        // Tracked only: a secret-classified destination (`.env`,
        // `secrets%252eenv`, ...) is structurally valid but the plaintext
        // projection flow refuses secret paths — persisting it would queue a
        // bookmark whose projection can only fail, and a plaintext bookmark
        // body must never be invited into secret space in the first place.
        let destination_path = match dohc_engine_files::classify_engine_file_path_normalized(
            &input.destination_path,
        ) {
            (dohc_engine_files::PathClassification::Tracked, Some(normalized)) => normalized,
            _ => {
                return Err(DomainError::chat(
                    "invalid-path",
                    "Bookmark destination path is invalid.",
                ));
            }
        };
        let mut input = input.clone();
        input.owner_user_id = owner_user_id;
        input.target_id = target_id;
        input.destination_path = destination_path;
        let now = input.now_ms;
        let outcome = self.write_with_pending_chat_replay(&input.workspace_id, faults, |tx| {
            let (thread_id, message_id) = match input.target_kind {
                BookmarkTargetKind::Thread => {
                    let thread = require_thread(tx, &input.workspace_id, &input.target_id)?;
                    (thread.thread_id, None)
                }
                BookmarkTargetKind::Message => {
                    let thread_id: Option<String> = tx
                        .query_row(
                            "SELECT thread_id FROM chat_messages \
                             WHERE workspace_id = ?1 AND message_id = ?2",
                            params![input.workspace_id, input.target_id],
                            |r| r.get(0),
                        )
                        .optional()
                        .map_err(DomainError::sql_corrupt)?;
                    let thread_id = thread_id.ok_or_else(|| {
                        DomainError::chat("message-not-found", "Bookmark message was not found.")
                    })?;
                    require_thread(tx, &input.workspace_id, &thread_id)?;
                    (thread_id, Some(input.target_id.clone()))
                }
            };
            let existing: Option<(String, String, String)> = tx
                .query_row(
                    "SELECT bookmark_id, destination_path, state FROM chat_bookmarks \
                     WHERE workspace_id = ?1 AND owner_user_id = ?2 \
                       AND target_kind = ?3 AND target_id = ?4",
                    params![
                        input.workspace_id,
                        input.owner_user_id,
                        input.target_kind.as_str(),
                        input.target_id
                    ],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .optional()
                .map_err(DomainError::sql_corrupt)?;
            let bookmark_id = if let Some((existing_id, prior_destination, prior_state)) = existing
            {
                let resets_projection =
                    prior_destination != input.destination_path || prior_state == "archived";
                tx.execute(
                    "UPDATE chat_bookmarks SET thread_id = ?3, message_id = ?4, mode = ?5, \
                       destination_path = ?6, state = 'active', updated_at_ms = ?7 \
                     WHERE workspace_id = ?1 AND bookmark_id = ?2",
                    params![
                        input.workspace_id,
                        existing_id,
                        thread_id,
                        message_id,
                        input.mode.as_str(),
                        input.destination_path,
                        now
                    ],
                )
                .map_err(DomainError::sql_persist)?;
                queue_bookmark_generation(tx, &input.workspace_id, &existing_id, now)?;
                if resets_projection {
                    tx.execute(
                        "UPDATE chat_bookmark_outbox SET projection_object_id = NULL \
                         WHERE workspace_id = ?1 AND bookmark_id = ?2",
                        params![input.workspace_id, existing_id],
                    )
                    .map_err(DomainError::sql_persist)?;
                }
                existing_id
            } else {
                let bookmark_id =
                    bookmark_id_for(&input.owner_user_id, input.target_kind, &input.target_id);
                tx.execute(
                    "INSERT INTO chat_bookmarks \
                     (workspace_id, bookmark_id, owner_user_id, target_kind, target_id, thread_id, \
                      message_id, mode, destination_path, state, created_at_ms, updated_at_ms) \
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'active', ?10, ?10)",
                    params![
                        input.workspace_id,
                        bookmark_id,
                        input.owner_user_id,
                        input.target_kind.as_str(),
                        input.target_id,
                        thread_id,
                        message_id,
                        input.mode.as_str(),
                        input.destination_path,
                        now
                    ],
                )
                .map_err(DomainError::sql_persist)?;
                tx.execute(
                    "INSERT INTO chat_bookmark_outbox \
                     (workspace_id, bookmark_id, generation, projected_generation, \
                      projection_state, updated_at_ms) VALUES (?1, ?2, 1, 0, 'pending', ?3)",
                    params![input.workspace_id, bookmark_id, now],
                )
                .map_err(DomainError::sql_persist)?;
                bookmark_id
            };
            require_bookmark(tx, &input.workspace_id, &input.owner_user_id, &bookmark_id)
        })?;
        committed(outcome)
    }

    /// List an owner's bookmarks, newest-updated first (`listBookmarks`).
    pub fn list_bookmarks(
        &self,
        workspace_id: &str,
        owner_user_id: &str,
        state: Option<&str>,
    ) -> Result<Vec<ChatBookmark>, DomainError> {
        let owner_user_id = normalize_feed_identity(owner_user_id, "Bookmark owner")?;
        if let Some(state) = state
            && state != "active"
            && state != "archived"
        {
            return Err(DomainError::chat(
                "invalid-bookmark-target",
                "Bookmark state is invalid.",
            ));
        }
        self.store.read_with(|conn| {
            let mut stmt = conn
                .prepare_cached(&format!(
                    "{BOOKMARK_SELECT} WHERE b.workspace_id = ?1 AND b.owner_user_id = ?2 \
                     AND (?3 IS NULL OR b.state = ?3) \
                     ORDER BY b.updated_at_ms DESC, b.bookmark_id LIMIT ?4"
                ))
                .map_err(DomainError::sql_corrupt)?;
            let rows = stmt
                .query_map(
                    params![workspace_id, owner_user_id, state, MAX_LIST_ROWS],
                    map_bookmark_row,
                )
                .map_err(DomainError::sql_corrupt)?;
            collect(rows)
        })
    }

    /// Point lookup (`findBookmark`): `None` when the bookmark does not
    /// exist for this owner.
    pub fn find_bookmark(
        &self,
        workspace_id: &str,
        owner_user_id: &str,
        bookmark_id: &str,
    ) -> Result<Option<ChatBookmark>, DomainError> {
        let owner_user_id = normalize_feed_identity(owner_user_id, "Bookmark owner")?;
        let bookmark_id = normalize_feed_identity(bookmark_id, "Bookmark id")?;
        self.store.read_with(|conn| {
            let mut stmt = conn
                .prepare_cached(&format!(
                    "{BOOKMARK_SELECT} WHERE b.workspace_id = ?1 AND b.owner_user_id = ?2                      AND b.bookmark_id = ?3"
                ))
                .map_err(DomainError::sql_corrupt)?;
            let rows = stmt
                .query_map(
                    params![workspace_id, owner_user_id, bookmark_id],
                    map_bookmark_row,
                )
                .map_err(DomainError::sql_corrupt)?;
            Ok(collect(rows)?.into_iter().next())
        })
    }

    /// Keyset page for the projection worker's poll. The exclusive coordinate
    /// is the oracle order `(outbox.updated_at_ms, bookmark_id)`.
    pub fn list_pending_bookmarks_page(
        &self,
        workspace_id: &str,
        owner_user_id: &str,
        limit: i64,
        after: Option<(i64, String)>,
    ) -> Result<Vec<PendingBookmarkRow>, DomainError> {
        let owner_user_id = normalize_feed_identity(owner_user_id, "Bookmark owner")?;
        // One look-ahead row lets the wire layer distinguish a complete page
        // from a prefix without an offset or an unbounded materialization.
        if !(1..=201).contains(&limit) {
            return Err(DomainError::chat(
                "invalid-bookmark-target",
                "Bookmark limit is invalid.",
            ));
        }
        let (has_after, after_updated_at_ms, after_bookmark_id) = chat_after(after);
        self.store.read_with(|conn| {
            let mut stmt = conn
                .prepare_cached(&format!(
                    "{PENDING_BOOKMARK_SELECT} \
                     WHERE b.workspace_id = ?1 AND b.owner_user_id = ?2 \
                       AND o.projection_state = 'pending' \
                       AND (?3 = 0 OR o.updated_at_ms > ?4 \
                         OR (o.updated_at_ms = ?4 AND b.bookmark_id > ?5)) \
                     ORDER BY o.updated_at_ms, b.bookmark_id LIMIT ?6"
                ))
                .map_err(DomainError::sql_corrupt)?;
            let rows = stmt
                .query_map(
                    params![
                        workspace_id,
                        owner_user_id,
                        has_after,
                        after_updated_at_ms,
                        after_bookmark_id,
                        limit
                    ],
                    |row| {
                        let bookmark = map_bookmark_row(row)?;
                        let outbox_updated_at_ms = row.get(17)?;
                        Ok(bookmark.map(|bookmark| PendingBookmarkRow {
                            bookmark,
                            outbox_updated_at_ms,
                        }))
                    },
                )
                .map_err(DomainError::sql_corrupt)?;
            collect(rows)
        })
    }

    /// Archive an active bookmark and queue the archive projection generation.
    /// Repeating the transition on an archived bookmark is idempotent.
    pub fn archive_bookmark(
        &mut self,
        workspace_id: &str,
        owner_user_id: &str,
        bookmark_id: &str,
        now_ms: i64,
        faults: &dyn FaultInjector,
    ) -> Result<ChatBookmark, DomainError> {
        let owner_user_id = normalize_feed_identity(owner_user_id, "Bookmark owner")?;
        non_empty(
            bookmark_id,
            "invalid-bookmark-target",
            "Bookmark id is required.",
        )?;
        let ws = workspace_id.to_owned();
        let owner = owner_user_id;
        let bid = bookmark_id.to_owned();
        let outcome = self.write_with_pending_chat_replay(&ws, faults, |tx| {
            let current = require_bookmark(tx, &ws, &owner, &bid)?;
            if current.state == "active" {
                tx.execute(
                    "UPDATE chat_bookmarks SET state = 'archived', updated_at_ms = ?3 \
                     WHERE workspace_id = ?1 AND bookmark_id = ?2",
                    params![ws, bid, now_ms],
                )
                .map_err(DomainError::sql_persist)?;
                queue_bookmark_generation(tx, &ws, &bid, now_ms)?;
            }
            require_bookmark(tx, &ws, &owner, &bid)
        })?;
        committed(outcome)
    }

    /// Queue a fresh projection generation. The request id is mandatory
    /// because semantic replay without it would increment twice.
    pub fn mark_bookmark_pending(
        &mut self,
        workspace_id: &str,
        owner_user_id: &str,
        bookmark_id: &str,
        request_id: &str,
        now_ms: i64,
        faults: &dyn FaultInjector,
    ) -> Result<ChatBookmark, DomainError> {
        let workspace_id = workspace_id.to_owned();
        let owner_user_id = normalize_feed_identity(owner_user_id, "Bookmark owner")?;
        let bookmark_id = normalize_feed_identity(bookmark_id, "Bookmark id")?;
        let payload_hash = hash_fields(&[
            workspace_id.as_bytes(),
            owner_user_id.as_bytes(),
            bookmark_id.as_bytes(),
        ]);
        if let Some((recorded_hash, generation)) = self
            .store
            .read_with(|conn| lookup_request_result(conn, request_id))?
        {
            if recorded_hash != payload_hash {
                return Err(DomainError::IdempotencyKeyReuseMismatch);
            }
            let mut bookmark = self.store.read_with(|conn| {
                require_bookmark(conn, &workspace_id, &owner_user_id, &bookmark_id)
            })?;
            bookmark.generation = generation;
            return Ok(bookmark);
        }
        let outcome = self.write_with_pending_chat_replay(&workspace_id, faults, |tx| {
            require_bookmark(tx, &workspace_id, &owner_user_id, &bookmark_id)?;
            queue_bookmark_generation(tx, &workspace_id, &bookmark_id, now_ms)?;
            let bookmark = require_bookmark(tx, &workspace_id, &owner_user_id, &bookmark_id)?;
            record_request_result(tx, request_id, &payload_hash, bookmark.generation, now_ms)?;
            Ok::<_, DomainError>(bookmark)
        })?;
        committed(outcome)
    }

    /// Queue a failed projection again at the same generation, so an archive
    /// whose page already moved finishes at that generation's path. Only a
    /// failed row at `generation` changes.
    pub fn retry_failed_bookmark(
        &mut self,
        workspace_id: &str,
        owner_user_id: &str,
        bookmark_id: &str,
        generation: i64,
        now_ms: i64,
        faults: &dyn FaultInjector,
    ) -> Result<ChatBookmarkTransition, DomainError> {
        let ws = workspace_id.to_owned();
        let owner = normalize_feed_identity(owner_user_id, "Bookmark owner")?;
        let bid = bookmark_id.to_owned();
        let outcome = self.write_with_pending_chat_replay(&ws, faults, |tx| {
            require_bookmark(tx, &ws, &owner, &bid)?;
            if !(1..=9_007_199_254_740_991).contains(&generation) {
                return Err(DomainError::chat(
                    "invalid-bookmark-target",
                    "Bookmark generation is invalid.",
                ));
            }
            let changed = tx
                .execute(
                    "UPDATE chat_bookmark_outbox \
                     SET projection_state = 'pending', failure_reason = NULL, updated_at_ms = ?4 \
                     WHERE workspace_id = ?1 AND bookmark_id = ?2 AND generation = ?3 \
                       AND projection_state = 'failed'",
                    params![ws, bid, generation, now_ms],
                )
                .map_err(DomainError::sql_persist)?;
            let bookmark = require_bookmark(tx, &ws, &owner, &bid)?;
            Ok::<_, DomainError>(ChatBookmarkTransition {
                bookmark,
                applied: changed == 1,
            })
        })?;
        committed(outcome)
    }

    /// Fence a pending bookmark generation into the failed state.
    #[allow(clippy::too_many_arguments)]
    pub fn mark_bookmark_failed(
        &mut self,
        workspace_id: &str,
        owner_user_id: &str,
        bookmark_id: &str,
        generation: i64,
        failure_reason: &str,
        now_ms: i64,
        faults: &dyn FaultInjector,
    ) -> Result<ChatBookmarkTransition, DomainError> {
        self.mark_bookmark_terminal(
            workspace_id,
            owner_user_id,
            bookmark_id,
            generation,
            Some(failure_reason),
            true,
            "failed",
            now_ms,
            faults,
        )
    }

    /// Fence a pending bookmark generation into the stale state.
    #[allow(clippy::too_many_arguments)]
    pub fn mark_bookmark_stale(
        &mut self,
        workspace_id: &str,
        owner_user_id: &str,
        bookmark_id: &str,
        generation: i64,
        failure_reason: Option<&str>,
        now_ms: i64,
        faults: &dyn FaultInjector,
    ) -> Result<ChatBookmarkTransition, DomainError> {
        self.mark_bookmark_terminal(
            workspace_id,
            owner_user_id,
            bookmark_id,
            generation,
            failure_reason,
            false,
            "stale",
            now_ms,
            faults,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn mark_bookmark_terminal(
        &mut self,
        workspace_id: &str,
        owner_user_id: &str,
        bookmark_id: &str,
        generation: i64,
        failure_reason: Option<&str>,
        reason_required: bool,
        projection_state: &'static str,
        now_ms: i64,
        faults: &dyn FaultInjector,
    ) -> Result<ChatBookmarkTransition, DomainError> {
        let ws = workspace_id.to_owned();
        let owner = normalize_feed_identity(owner_user_id, "Bookmark owner")?;
        let bid = bookmark_id.to_owned();
        let failure_reason = failure_reason.map(str::to_owned);
        let outcome = self.write_with_pending_chat_replay(&ws, faults, |tx| {
            require_bookmark(tx, &ws, &owner, &bid)?;
            if !(1..=9_007_199_254_740_991).contains(&generation) {
                return Err(DomainError::chat(
                    "invalid-bookmark-target",
                    "Bookmark generation is invalid.",
                ));
            }
            let failure_reason =
                normalize_bookmark_reason(failure_reason.as_deref(), reason_required)?;
            let changed = tx
                .execute(
                    "UPDATE chat_bookmark_outbox \
                     SET projection_state = ?4, failure_reason = ?5, updated_at_ms = ?6 \
                     WHERE workspace_id = ?1 AND bookmark_id = ?2 AND generation = ?3 \
                       AND projection_state = 'pending'",
                    params![
                        ws,
                        bid,
                        generation,
                        projection_state,
                        failure_reason,
                        now_ms
                    ],
                )
                .map_err(DomainError::sql_persist)?;
            let bookmark = require_bookmark(tx, &ws, &owner, &bid)?;
            Ok::<_, DomainError>(ChatBookmarkTransition {
                bookmark,
                applied: changed == 1,
            })
        })?;
        committed(outcome)
    }

    /// Mark a bookmark projection ready, fenced by a generation CAS
    /// (`markBookmarkReady`): the outbox row flips to `ready` Only when the
    /// finished `generation` is still the current pending one. A stale worker
    /// (generation N after N+1 was queued) matches no row → `applied = false`,
    /// no lost update.
    #[allow(clippy::too_many_arguments)]
    pub fn mark_bookmark_ready(
        &mut self,
        workspace_id: &str,
        owner_user_id: &str,
        bookmark_id: &str,
        generation: i64,
        projected_at_ms: i64,
        projection_object_id: Option<&str>,
        projection_path: Option<&str>,
        faults: &dyn FaultInjector,
    ) -> Result<ChatBookmarkTransition, DomainError> {
        let owner_user_id = normalize_feed_identity(owner_user_id, "Bookmark owner")?;
        non_empty(
            bookmark_id,
            "invalid-bookmark-target",
            "Bookmark id is required.",
        )?;
        // Same bound as the failed/stale transitions: a generation above
        // JS Number.MAX_SAFE_INTEGER is a malformed coordinate (worker or
        // serialization bug) and must refuse, not read as merely stale.
        if !(1..=9_007_199_254_740_991).contains(&generation) {
            return Err(DomainError::chat(
                "invalid-bookmark-target",
                "Bookmark generation is invalid.",
            ));
        }
        let projection_identity = match (projection_object_id, projection_path) {
            (None, None) => None,
            (Some(object_id), Some(path)) => {
                let object_id = object_id.trim_matches(is_js_trim_ws);
                if object_id.is_empty()
                    || object_id.encode_utf16().count() > 256
                    || has_projection_control_char(object_id)
                {
                    return Err(DomainError::chat(
                        "invalid-bookmark-target",
                        "Bookmark projection object id is invalid.",
                    ));
                }
                crate::store::validate_path(path).map_err(|_| {
                    DomainError::chat(
                        "invalid-bookmark-target",
                        "Bookmark projection path is invalid.",
                    )
                })?;
                Some((object_id.to_owned(), path.to_owned()))
            }
            _ => {
                return Err(DomainError::chat(
                    "invalid-bookmark-target",
                    "Projection identity and path must be recorded together.",
                ));
            }
        };
        let ws = workspace_id.to_owned();
        let owner = owner_user_id;
        let bid = bookmark_id.to_owned();
        let outcome = self.write_with_pending_chat_replay(&ws, faults, |tx| {
            let current = require_bookmark(tx, &ws, &owner, &bid)?;
            if let Some((projection_object_id, projection_path)) = &projection_identity
                && current.generation == generation
                && current.projection_state == "pending"
            {
                let claimed = tx
                    .execute(
                        "UPDATE chat_bookmark_outbox \
                         SET projection_object_id = ?4 \
                         WHERE workspace_id = ?1 AND bookmark_id = ?2 \
                           AND generation = ?3 AND projection_state = 'pending' \
                           AND (projection_object_id IS NULL OR projection_object_id = ?4) \
                           AND EXISTS ( \
                             SELECT 1 FROM chat_bookmarks b \
                             WHERE b.workspace_id = chat_bookmark_outbox.workspace_id \
                               AND b.bookmark_id = chat_bookmark_outbox.bookmark_id \
                               AND b.destination_path = ?5 \
                           )",
                        params![ws, bid, generation, projection_object_id, projection_path],
                    )
                    .map_err(DomainError::sql_persist)?;
                if claimed != 1 {
                    return Err(DomainError::chat(
                        "invalid-bookmark-target",
                        "Bookmark projection ownership no longer matches.",
                    ));
                }
            }
            let changed = tx
                .execute(
                    "UPDATE chat_bookmark_outbox \
                     SET projected_generation = ?3, projection_state = 'ready', \
                         last_projected_at_ms = ?4, failure_reason = NULL, updated_at_ms = ?4 \
                     WHERE workspace_id = ?1 AND bookmark_id = ?2 AND generation = ?3 \
                       AND projection_state = 'pending'",
                    params![ws, bid, generation, projected_at_ms],
                )
                .map_err(DomainError::sql_persist)?;
            let bookmark = require_bookmark(tx, &ws, &owner, &bid)?;
            Ok::<_, DomainError>(ChatBookmarkTransition {
                bookmark,
                applied: changed == 1,
            })
        })?;
        committed(outcome)
    }
}

/// The personal-feed candidate query: exact TS visibility predicate with a
/// keyset cursor gated by `?3` (has_cursor). Newest first.
const PERSONAL_FEED_SQL: &str = "\
SELECT m.message_id, m.thread_id, m.created_at_ms
FROM chat_messages m
JOIN chat_threads t ON t.workspace_id = m.workspace_id AND t.thread_id = m.thread_id
LEFT JOIN chat_channels c ON c.workspace_id = t.workspace_id AND c.channel_id = t.channel_id
WHERE m.workspace_id = ?1
  AND t.lane = 'posts'
  AND (t.channel_id IS NULL OR c.kind <> 'dm')
  AND (t.channel_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM chat_channel_placeholders placeholder
    WHERE placeholder.workspace_id = t.workspace_id
      AND placeholder.channel_id = t.channel_id))
  AND (
    EXISTS (SELECT 1 FROM chat_follows f WHERE f.workspace_id = m.workspace_id
      AND f.owner_user_id = ?2 AND f.state = 'following'
      AND f.target_kind = CASE m.author_kind WHEN 'agent' THEN 'agent' WHEN 'human' THEN 'person' END
      AND f.target_id = m.author_user_id)
    OR EXISTS (SELECT 1 FROM chat_follows f WHERE f.workspace_id = m.workspace_id
      AND f.owner_user_id = ?2 AND f.state = 'following'
      AND f.target_kind = 'thread' AND f.target_id = m.thread_id)
    OR (
      m.message_id = (SELECT first.message_id FROM chat_messages first
        WHERE first.workspace_id = m.workspace_id AND first.thread_id = m.thread_id
        ORDER BY first.created_at_ms, first.message_id LIMIT 1)
      AND EXISTS (SELECT 1 FROM chat_channel_wire_ids w
        JOIN chat_follows f ON f.workspace_id = w.workspace_id
          AND f.owner_user_id = ?2 AND f.state = 'following'
          AND f.target_kind = 'channel' AND f.target_id = w.wire_id
        WHERE w.workspace_id = t.workspace_id AND w.channel_id = t.channel_id))
  )
  AND (?3 = 0 OR (m.created_at_ms < ?4 OR (m.created_at_ms = ?4 AND m.message_id < ?5)))
ORDER BY m.created_at_ms DESC, m.message_id DESC
LIMIT ?6";

/// Single-coordinate visibility probe: the personal-feed predicate pinned to one
/// `(message_id ?3, created_at_ms ?4)` for owner `?2` in workspace `?1`
/// (`markPersonalFeedSeen`'s visibility gate).
const FEED_COORDINATE_VISIBLE_SQL: &str = "\
SELECT 1
FROM chat_messages m
JOIN chat_threads t ON t.workspace_id = m.workspace_id AND t.thread_id = m.thread_id
LEFT JOIN chat_channels c ON c.workspace_id = t.workspace_id AND c.channel_id = t.channel_id
WHERE m.workspace_id = ?1 AND m.message_id = ?3 AND m.created_at_ms = ?4
  AND t.lane = 'posts'
  AND (t.channel_id IS NULL OR c.kind <> 'dm')
  AND (t.channel_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM chat_channel_placeholders placeholder
    WHERE placeholder.workspace_id = t.workspace_id
      AND placeholder.channel_id = t.channel_id))
  AND (
    EXISTS (SELECT 1 FROM chat_follows f WHERE f.workspace_id = m.workspace_id
      AND f.owner_user_id = ?2 AND f.state = 'following'
      AND f.target_kind = CASE m.author_kind WHEN 'agent' THEN 'agent' WHEN 'human' THEN 'person' END
      AND f.target_id = m.author_user_id)
    OR EXISTS (SELECT 1 FROM chat_follows f WHERE f.workspace_id = m.workspace_id
      AND f.owner_user_id = ?2 AND f.state = 'following'
      AND f.target_kind = 'thread' AND f.target_id = m.thread_id)
    OR (
      m.message_id = (SELECT first.message_id FROM chat_messages first
        WHERE first.workspace_id = m.workspace_id AND first.thread_id = m.thread_id
        ORDER BY first.created_at_ms, first.message_id LIMIT 1)
      AND EXISTS (SELECT 1 FROM chat_channel_wire_ids w
        JOIN chat_follows f ON f.workspace_id = w.workspace_id
          AND f.owner_user_id = ?2 AND f.state = 'following'
          AND f.target_kind = 'channel' AND f.target_id = w.wire_id
        WHERE w.workspace_id = t.workspace_id AND w.channel_id = t.channel_id))
  )
LIMIT 1";

const BOOKMARK_SELECT: &str = "\
SELECT b.bookmark_id, b.owner_user_id, b.target_kind, b.target_id, b.thread_id, b.message_id, \
       b.mode, b.destination_path, b.state, b.created_at_ms, b.updated_at_ms, \
       o.generation, o.projected_generation, o.projection_state, o.last_projected_at_ms, \
       o.projection_object_id, o.failure_reason \
FROM chat_bookmarks b \
JOIN chat_bookmark_outbox o \
  ON o.workspace_id = b.workspace_id AND o.bookmark_id = b.bookmark_id";

const PENDING_BOOKMARK_SELECT: &str = "\
SELECT b.bookmark_id, b.owner_user_id, b.target_kind, b.target_id, b.thread_id, b.message_id, \
       b.mode, b.destination_path, b.state, b.created_at_ms, b.updated_at_ms, \
       o.generation, o.projected_generation, o.projection_state, o.last_projected_at_ms, \
       o.projection_object_id, o.failure_reason, o.updated_at_ms AS outbox_updated_at_ms \
FROM chat_bookmarks b \
JOIN chat_bookmark_outbox o \
  ON o.workspace_id = b.workspace_id AND o.bookmark_id = b.bookmark_id";

fn committed<T>(outcome: TxnOutcome<T>) -> Result<T, DomainError> {
    match outcome {
        TxnOutcome::Committed(value) => Ok(value),
        TxnOutcome::Crashed { .. } => Err(DomainError::Storage(StorageError::persist_public(
            std::io::Error::other("crash fault fired before ack"),
        ))),
    }
}

fn collect<T>(
    rows: impl Iterator<Item = rusqlite::Result<Result<T, DomainError>>>,
) -> Result<Vec<T>, DomainError> {
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(DomainError::sql_corrupt)??);
    }
    Ok(out)
}

/// Requeue every active `live` bookmark on a thread for reprojection after a new
/// message (`markLiveBookmarksPending`), so a live projection never goes
/// permanently stale. Bumps the generation-CAS token + resets `pending`.
fn mark_live_bookmarks_pending(
    tx: &Transaction<'_>,
    workspace_id: &str,
    thread_id: &str,
    now_ms: i64,
) -> Result<(), DomainError> {
    tx.execute(
        "UPDATE chat_bookmark_outbox \
         SET generation = generation + 1, projection_state = 'pending', \
             failure_reason = NULL, updated_at_ms = ?3 \
         WHERE workspace_id = ?1 AND bookmark_id IN ( \
           SELECT bookmark_id FROM chat_bookmarks \
           WHERE workspace_id = ?1 AND thread_id = ?2 AND mode = 'live' AND state = 'active')",
        params![workspace_id, thread_id, now_ms],
    )
    .map_err(DomainError::sql_persist)?;
    Ok(())
}

fn insert_attachment(
    tx: &Transaction<'_>,
    workspace_id: &str,
    attachment: &ChatAttachment,
) -> Result<(), DomainError> {
    let inserted = tx
        .execute(
            "INSERT OR IGNORE INTO chat_attachments \
         (workspace_id, attachment_id, thread_id, message_id, target_kind, object_id, \
          path_hint, heading_text, heading_anchor, heading_occurrence, created_at_ms) \
         VALUES (?1, ?2, ?3, ?4, 'file', ?5, ?6, ?7, ?8, ?9, ?10)",
            params![
                workspace_id,
                attachment.attachment_id,
                attachment.thread_id,
                attachment.message_id,
                attachment.object_id,
                attachment.path_hint,
                attachment.heading_text,
                attachment.heading_anchor,
                attachment.heading_occurrence,
                attachment.created_at_ms
            ],
        )
        .map_err(DomainError::sql_persist)?;
    if inserted > 0 {
        bump_chat_conversation_revision(tx, workspace_id, &attachment.thread_id)?;
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn add_local_attachments(
    tx: &Transaction<'_>,
    workspace_id: &str,
    thread_id: &str,
    message_id: &str,
    attachments: &[LocalAttachmentInput],
    created_at_ms: i64,
    replicate: bool,
    claims: &mut Vec<crate::AutomationClaim>,
) -> Result<Vec<ChatAttachment>, DomainError> {
    let mut stored = Vec::with_capacity(attachments.len());
    for input in attachments {
        let attachment = ChatAttachment {
            attachment_id: attachment_id_for(
                message_id,
                &input.object_id,
                input.heading_anchor.as_deref(),
                input.heading_occurrence,
            ),
            thread_id: thread_id.to_owned(),
            message_id: message_id.to_owned(),
            object_id: Some(input.object_id.clone()),
            path_hint: input.path_hint.clone(),
            heading_text: input.heading_text.clone(),
            heading_anchor: input.heading_anchor.clone(),
            heading_occurrence: input.heading_occurrence,
            created_at_ms,
        };
        insert_attachment(tx, workspace_id, &attachment)?;
        let mut payload = serde_json::json!({
            "attachmentId": attachment.attachment_id,
            "threadId": attachment.thread_id,
            "messageId": attachment.message_id,
            "targetKind": "file",
            "objectId": attachment.object_id,
            "createdAtMs": attachment.created_at_ms,
        });
        let payload = payload
            .as_object_mut()
            .expect("attachment payload is an object");
        if let Some(path_hint) = &attachment.path_hint {
            payload.insert("pathHint".to_owned(), serde_json::json!(path_hint));
        }
        if let Some(heading_text) = &attachment.heading_text {
            payload.insert("headingText".to_owned(), serde_json::json!(heading_text));
        }
        if let Some(heading_anchor) = &attachment.heading_anchor {
            payload.insert(
                "headingAnchor".to_owned(),
                serde_json::json!(heading_anchor),
            );
        }
        if let Some(heading_occurrence) = attachment.heading_occurrence {
            payload.insert(
                "headingOccurrence".to_owned(),
                serde_json::json!(heading_occurrence),
            );
        }
        if replicate {
            journal_local_op_in_tx(
                tx,
                workspace_id,
                "chat.attachment.add",
                &serde_json::Value::Object(payload.clone()),
                created_at_ms,
                claims,
            )?;
        }
        stored.push(attachment);
    }
    Ok(stored)
}

fn attachments_for_message(
    conn: &Connection,
    workspace_id: &str,
    thread_id: &str,
    message_id: &str,
) -> Result<Vec<ChatAttachment>, DomainError> {
    let mut stmt = conn
        .prepare_cached(
            "SELECT attachment_id, thread_id, message_id, target_kind, object_id, path_hint, \
                    heading_text, heading_anchor, heading_occurrence, created_at_ms \
             FROM chat_attachments WHERE workspace_id = ?1 AND thread_id = ?2 AND message_id = ?3 \
             ORDER BY created_at_ms, attachment_id",
        )
        .map_err(DomainError::sql_corrupt)?;
    let rows = stmt
        .query_map(
            params![workspace_id, thread_id, message_id],
            map_attachment_row,
        )
        .map_err(DomainError::sql_corrupt)?;
    collect(rows)
}

fn active_reactions_for_messages(
    conn: &Connection,
    workspace_id: &str,
    message_ids: &[String],
) -> Result<HashMap<String, Vec<ChatReaction>>, DomainError> {
    let mut grouped = HashMap::new();
    if message_ids.is_empty() {
        return Ok(grouped);
    }
    let message_ids_json =
        serde_json::to_string(message_ids).map_err(|_| DomainError::StateCorrupt {
            reason: "reaction hydration id set is corrupt",
        })?;
    let mut stmt = conn
        .prepare_cached(
            "SELECT r.reaction_id, r.thread_id, r.message_id, r.emoji, r.author_id, \
                    r.author_kind, r.author_display_name, r.state, r.at_ms, r.author_agent_id \
             FROM chat_reactions r \
             JOIN chat_messages m ON m.workspace_id = r.workspace_id \
               AND m.thread_id = r.thread_id AND m.message_id = r.message_id \
             WHERE r.workspace_id = ?1 \
               AND r.message_id IN (SELECT value FROM json_each(?2)) \
               AND r.state = 'added' \
             ORDER BY r.message_id, r.at_ms, r.reaction_id",
        )
        .map_err(DomainError::sql_corrupt)?;
    let rows = stmt
        .query_map(params![workspace_id, message_ids_json], map_reaction_row)
        .map_err(DomainError::sql_corrupt)?;
    for row in rows {
        let reaction = row.map_err(DomainError::sql_corrupt)??;
        grouped
            .entry(reaction.message_id.clone())
            .or_insert_with(Vec::new)
            .push(reaction);
    }
    Ok(grouped)
}

/// Batched [`attachments_for_message`]: one query for the whole batch instead
/// of one per message. The `chat_messages` join pins each attachment to its
/// own message's thread, so the result is exactly the union of the per-message
/// lookups, and the global `(created_at_ms, attachment_id)` order preserves
/// each message's per-message order. The batch may repeat a message (a feed
/// page's shared opening or parent); every occurrence gets the full set.
fn hydrate_attachments_for_messages<'a>(
    conn: &Connection,
    workspace_id: &str,
    messages: impl IntoIterator<Item = &'a mut ChatMessage>,
) -> Result<(), DomainError> {
    let messages: Vec<&mut ChatMessage> = messages.into_iter().collect();
    if messages.is_empty() {
        return Ok(());
    }
    let mut seen = HashSet::new();
    let message_ids: Vec<&str> = messages
        .iter()
        .map(|message| message.message_id.as_str())
        .filter(|message_id| seen.insert(*message_id))
        .collect();
    let message_ids_json =
        serde_json::to_string(&message_ids).map_err(|_| DomainError::StateCorrupt {
            reason: "attachment hydration id set is corrupt",
        })?;
    let mut stmt = conn
        .prepare_cached(
            "SELECT a.attachment_id, a.thread_id, a.message_id, a.target_kind, a.object_id, \
                    a.path_hint, a.heading_text, a.heading_anchor, a.heading_occurrence, \
                    a.created_at_ms \
             FROM json_each(?2) AS ids \
             JOIN chat_messages m ON m.workspace_id = ?1 AND m.message_id = ids.value \
             JOIN chat_attachments a ON a.workspace_id = m.workspace_id \
               AND a.thread_id = m.thread_id AND a.message_id = m.message_id \
             ORDER BY a.created_at_ms, a.attachment_id",
        )
        .map_err(DomainError::sql_corrupt)?;
    let rows = stmt
        .query_map(params![workspace_id, message_ids_json], map_attachment_row)
        .map_err(DomainError::sql_corrupt)?;
    let mut grouped: HashMap<String, Vec<ChatAttachment>> = HashMap::new();
    for row in rows {
        let attachment = row.map_err(DomainError::sql_corrupt)??;
        grouped
            .entry(attachment.message_id.clone())
            .or_default()
            .push(attachment);
    }
    for message in messages {
        message.attachments = grouped
            .get(&message.message_id)
            .cloned()
            .unwrap_or_default();
    }
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FeedCoordinateResolution {
    Visible,
    Missing,
    Disallowed,
}

/// Resolve a feed coordinate separately from its receiver-private visibility.
pub fn resolve_feed_coordinate(
    conn: &Connection,
    workspace_id: &str,
    owner_user_id: &str,
    created_at_ms: i64,
    message_id: &str,
) -> Result<FeedCoordinateResolution, DomainError> {
    let target: Option<(i64, Option<String>, Option<String>, bool)> = conn
        .query_row(
            "SELECT m.created_at_ms,t.channel_id,c.kind,EXISTS( \
               SELECT 1 FROM chat_channel_placeholders p \
               WHERE p.workspace_id=t.workspace_id AND p.channel_id=t.channel_id) \
             FROM chat_messages m \
             JOIN chat_threads t \
               ON t.workspace_id=m.workspace_id AND t.thread_id=m.thread_id \
             LEFT JOIN chat_channels c \
               ON c.workspace_id=t.workspace_id AND c.channel_id=t.channel_id \
             WHERE m.workspace_id = ?1 AND m.message_id = ?2",
            params![workspace_id, message_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()
        .map_err(DomainError::sql_corrupt)?;
    let Some((stored_created_at_ms, channel_id, channel_kind, placeholder)) = target else {
        return Ok(FeedCoordinateResolution::Missing);
    };
    if stored_created_at_ms != created_at_ms {
        return Ok(FeedCoordinateResolution::Disallowed);
    }
    if channel_id.is_some() && (channel_kind.is_none() || placeholder) {
        return Ok(FeedCoordinateResolution::Missing);
    }
    if channel_kind.as_deref() == Some("dm") {
        return Ok(FeedCoordinateResolution::Disallowed);
    }
    let found: Option<i64> = conn
        .query_row(
            FEED_COORDINATE_VISIBLE_SQL,
            params![workspace_id, owner_user_id, message_id, created_at_ms],
            |r| r.get(0),
        )
        .optional()
        .map_err(DomainError::sql_corrupt)?;
    Ok(if found.is_some() {
        FeedCoordinateResolution::Visible
    } else {
        FeedCoordinateResolution::Missing
    })
}

/// Whether a `(created_at_ms, message_id)` coordinate names a message currently
/// visible to `owner_user_id` under the personal-feed predicate. Used to gate
/// `mark_feed_seen` so receiver-private state cannot skip past unseen items.
pub fn feed_coordinate_visible(
    conn: &Connection,
    workspace_id: &str,
    owner_user_id: &str,
    created_at_ms: i64,
    message_id: &str,
) -> Result<bool, DomainError> {
    Ok(
        resolve_feed_coordinate(conn, workspace_id, owner_user_id, created_at_ms, message_id)?
            == FeedCoordinateResolution::Visible,
    )
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FollowTargetResolution {
    Followable,
    Missing,
    Disallowed,
}

/// Resolve a follow target separately from the local DM-visibility rule.
pub fn resolve_follow_target(
    conn: &Connection,
    workspace_id: &str,
    target_kind: FollowTargetKind,
    target_id: &str,
) -> Result<FollowTargetResolution, DomainError> {
    match target_kind {
        FollowTargetKind::Channel => {
            let target: Option<(String, bool)> = conn
                .query_row(
                    "SELECT c.kind, EXISTS( \
                       SELECT 1 FROM chat_channel_placeholders p \
                       WHERE p.workspace_id = c.workspace_id AND p.channel_id = c.channel_id) \
                     FROM chat_channel_wire_ids w \
                     JOIN chat_channels c \
                       ON c.workspace_id = w.workspace_id AND c.channel_id = w.channel_id \
                     WHERE w.workspace_id = ?1 AND w.wire_id = ?2",
                    params![workspace_id, target_id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .optional()
                .map_err(DomainError::sql_corrupt)?;
            match target {
                None | Some((_, true)) => return Ok(FollowTargetResolution::Missing),
                Some((kind, false)) if kind == "dm" => {
                    return Ok(FollowTargetResolution::Disallowed);
                }
                Some(_) => {}
            }
        }
        FollowTargetKind::Thread => {
            let target: Option<(Option<String>, Option<String>, bool)> = conn
                .query_row(
                    "SELECT t.channel_id, c.kind, EXISTS( \
                       SELECT 1 FROM chat_channel_placeholders p \
                       WHERE p.workspace_id = t.workspace_id AND p.channel_id = t.channel_id) \
                     FROM chat_threads t \
                     LEFT JOIN chat_channels c \
                       ON c.workspace_id = t.workspace_id AND c.channel_id = t.channel_id \
                     WHERE t.workspace_id = ?1 AND t.thread_id = ?2",
                    params![workspace_id, target_id],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )
                .optional()
                .map_err(DomainError::sql_corrupt)?;
            match target {
                None => return Ok(FollowTargetResolution::Missing),
                Some((Some(_), None, _)) | Some((Some(_), Some(_), true)) => {
                    return Ok(FollowTargetResolution::Missing);
                }
                Some((Some(_), Some(kind), false)) if kind == "dm" => {
                    return Ok(FollowTargetResolution::Disallowed);
                }
                Some(_) => {}
            }
        }
        FollowTargetKind::Person | FollowTargetKind::Agent => {
            let author_kind = match target_kind {
                FollowTargetKind::Agent => "agent",
                FollowTargetKind::Person => "human",
                _ => unreachable!(),
            };
            let followable: i64 = conn
                .query_row(
                    "SELECT COUNT(*) \
                     FROM chat_messages m \
                     JOIN chat_threads t \
                       ON t.workspace_id = m.workspace_id AND t.thread_id = m.thread_id \
                     LEFT JOIN chat_channels c \
                       ON c.workspace_id = t.workspace_id AND c.channel_id = t.channel_id \
                     LEFT JOIN chat_channel_placeholders p \
                       ON p.workspace_id = t.workspace_id AND p.channel_id = t.channel_id \
                     WHERE m.workspace_id = ?1 AND m.author_user_id = ?2 \
                       AND m.author_kind = ?3 \
                       AND (t.channel_id IS NULL OR \
                         (c.kind <> 'dm' AND p.channel_id IS NULL))",
                    params![workspace_id, target_id, author_kind],
                    |row| row.get(0),
                )
                .map_err(DomainError::sql_corrupt)?;
            if followable > 0 {
                return Ok(FollowTargetResolution::Followable);
            }
            return Ok(FollowTargetResolution::Missing);
        }
    }
    Ok(FollowTargetResolution::Followable)
}

/// Apply the local follow-target existence and DM-visibility rule.
pub fn validate_follow_target(
    conn: &Connection,
    workspace_id: &str,
    target_kind: FollowTargetKind,
    target_id: &str,
) -> Result<(), DomainError> {
    if resolve_follow_target(conn, workspace_id, target_kind, target_id)?
        != FollowTargetResolution::Followable
    {
        return Err(DomainError::chat(
            "invalid-follow-target",
            "Follow target is not followable.",
        ));
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingChatRefusal {
    pub origin_id: String,
    pub origin_seq: i64,
    pub op_kind: String,
    pub reason: &'static str,
}

/// What replaying parked chat coordinates did: the ones it refused, and the
/// Group automation claims the messages it stored took.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct PendingChatReplay {
    pub refusals: Vec<PendingChatRefusal>,
    pub automation_claims: Vec<crate::AutomationClaim>,
}

#[allow(clippy::too_many_arguments)]
fn insert_channel(
    tx: &Transaction<'_>,
    workspace_id: &str,
    channel_id: &str,
    name: &str,
    slug: &str,
    kind: ChatChannelKind,
    group: &ChannelGroup,
    agent_id: Option<&str>,
    now_ms: i64,
) -> Result<(), DomainError> {
    tx.execute(
        "INSERT INTO chat_channels \
         (workspace_id, channel_id, name, slug, kind, created_at_ms, updated_at_ms, \
          type, purpose, folder_path, agent_id) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6, ?7, ?8, ?9, ?10)",
        params![
            workspace_id,
            channel_id,
            name,
            slug,
            kind.as_str(),
            now_ms,
            group.channel_type.as_str(),
            group.purpose,
            group.folder_path,
            agent_id
        ],
    )
    .map_err(DomainError::sql_persist)?;
    Ok(())
}

/// Create a channel every computer names with the same wire id, and journal
/// it under that id.
#[allow(clippy::too_many_arguments)]
fn create_well_known_channel(
    tx: &Transaction<'_>,
    claims: &mut Vec<crate::AutomationClaim>,
    workspace_id: &str,
    channel_id: &str,
    name: &str,
    slug: &str,
    kind: ChatChannelKind,
    agent_id: Option<&str>,
    wire_id: &str,
    now_ms: i64,
) -> Result<ChatChannel, DomainError> {
    let group = ChannelGroup::default();
    insert_channel(
        tx,
        workspace_id,
        channel_id,
        name,
        slug,
        kind,
        &group,
        agent_id,
        now_ms,
    )?;
    record_channel_wire_id(tx, workspace_id, wire_id, channel_id)?;
    journal_local_op_in_tx(
        tx,
        workspace_id,
        "chat.channel.create",
        &channel_create_payload(channel_id, name, slug, kind, &group, now_ms, wire_id),
        now_ms,
        claims,
    )?;
    Ok(ChatChannel {
        workspace_id: workspace_id.to_owned(),
        channel_id: channel_id.to_owned(),
        name: name.to_owned(),
        slug: slug.to_owned(),
        kind,
        group,
        agent_id: agent_id.map(str::to_owned),
        created_at_ms: now_ms,
        updated_at_ms: now_ms,
    })
}

/// A local channel id may not be a well-known wire id: it would poison
/// channel-wire lookups and thread payloads under sync. Nor may a group take
/// the id General or an agent's chat has on every computer.
fn refuse_reserved_channel_id(channel_id: &str) -> Result<(), DomainError> {
    if channel_id == GENERAL_CHANNEL_WIRE_ID
        || agent_id_for_channel_wire_id(channel_id).is_some()
        || is_well_known_channel_id(channel_id)
    {
        return Err(DomainError::InvalidInput {
            reason: "channel id is reserved",
        });
    }
    Ok(())
}

/// The `chat.channel.create` wire payload. The group fields ride beside the
/// kind so a receiving replica draws the group the way its creator did.
fn channel_create_payload(
    channel_id: &str,
    name: &str,
    slug: &str,
    kind: ChatChannelKind,
    group: &ChannelGroup,
    created_at_ms: i64,
    wire_id: &str,
) -> serde_json::Value {
    let mut payload = serde_json::json!({
        "channelId": channel_id,
        "name": name,
        "slug": slug,
        "kind": kind.as_str(),
        "type": group.channel_type.as_str(),
        "purpose": group.purpose,
        "createdAtMs": created_at_ms,
        "wireId": wire_id,
    });
    if let Some(folder) = &group.folder_path {
        payload["folderPath"] = serde_json::json!(folder);
    }
    payload
}

/// Trim and bound the group fields. A `dm` or `agent` channel has no folder;
/// a folder path is workspace-relative with no leading, trailing, or doubled
/// separator and no `.` or `..` segment.
pub fn normalize_channel_group(
    group: ChannelGroup,
    kind: ChatChannelKind,
) -> Result<ChannelGroup, DomainError> {
    let purpose = group.purpose.trim().to_owned();
    if purpose.encode_utf16().count() > MAX_CHANNEL_PURPOSE_CHARS || purpose.contains(['\n', '\r'])
    {
        return Err(DomainError::chat(
            "invalid-channel-purpose",
            "A group's purpose is one line of at most 200 characters.",
        ));
    }
    let folder_path = match group.folder_path {
        None => None,
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                None
            } else {
                if kind != ChatChannelKind::Channel {
                    return Err(DomainError::chat(
                        "invalid-channel-folder",
                        "Only a group has a folder.",
                    ));
                }
                if raw != trimmed
                    || trimmed.chars().count() > MAX_CHANNEL_FOLDER_PATH_CHARS
                    || !matches!(crate::validate_addressable_plaintext_path(&raw), Ok(normalized) if normalized == raw)
                {
                    return Err(DomainError::chat(
                        "invalid-channel-folder",
                        "A group's folder is a workspace-relative path.",
                    ));
                }
                Some(trimmed.to_owned())
            }
        }
    };
    Ok(ChannelGroup {
        channel_type: group.channel_type,
        purpose,
        folder_path,
    })
}

fn record_channel_wire_id(
    conn: &Connection,
    workspace_id: &str,
    wire_id: &str,
    channel_id: &str,
) -> Result<(), DomainError> {
    conn.execute(
        "INSERT OR IGNORE INTO chat_channel_wire_ids (workspace_id, wire_id, channel_id) \
         VALUES (?1, ?2, ?3)",
        params![workspace_id, wire_id, channel_id],
    )
    .map_err(DomainError::sql_persist)?;
    Ok(())
}

/// Scalar subquery for a channel's canonical wire id: the lowest mapped wire
/// id. `get_channel_wire_id` and `list_channels` share it so both return the
/// same id for a channel with several mappings.
fn canonical_channel_wire_id_sql(workspace_id: &str, channel_id: &str) -> String {
    format!(
        "(SELECT w.wire_id FROM chat_channel_wire_ids w \
          WHERE w.workspace_id = {workspace_id} AND w.channel_id = {channel_id} \
          ORDER BY w.wire_id LIMIT 1)"
    )
}

fn wire_id_for_channel_id(
    conn: &Connection,
    workspace_id: &str,
    channel_id: &str,
) -> Result<Option<String>, DomainError> {
    let sql = format!("SELECT {}", canonical_channel_wire_id_sql("?1", "?2"));
    conn.prepare_cached(&sql)
        .and_then(|mut stmt| {
            stmt.query_row(params![workspace_id, channel_id], |row| {
                row.get::<_, Option<String>>(0)
            })
        })
        .map_err(DomainError::sql_corrupt)
}

fn channel_by_id(
    conn: &Connection,
    workspace_id: &str,
    channel_id: &str,
) -> Result<Option<ChatChannel>, DomainError> {
    conn.query_row(
        "SELECT workspace_id, channel_id, name, slug, kind, created_at_ms, updated_at_ms, \
                type, purpose, folder_path, agent_id \
         FROM chat_channels WHERE workspace_id = ?1 AND channel_id = ?2",
        params![workspace_id, channel_id],
        map_channel_row,
    )
    .optional()
    .map_err(DomainError::sql_corrupt)?
    .transpose()
}

fn channel_by_slug(
    conn: &Connection,
    workspace_id: &str,
    slug: &str,
) -> Result<Option<ChatChannel>, DomainError> {
    conn.query_row(
        "SELECT workspace_id, channel_id, name, slug, kind, created_at_ms, updated_at_ms, \
                type, purpose, folder_path, agent_id \
         FROM chat_channels WHERE workspace_id = ?1 AND slug = ?2",
        params![workspace_id, slug],
        map_channel_row,
    )
    .optional()
    .map_err(DomainError::sql_corrupt)?
    .transpose()
}

/// Free an agent's slug for its chat. A group an earlier build named like the
/// agent's chat keeps its name and moves to a slug no agent chat can have, and
/// so does any other chat there.
pub fn free_agent_channel_slug(
    tx: &Transaction<'_>,
    workspace_id: &str,
    agent_id: &str,
    slug: &str,
) -> Result<(), DomainError> {
    let holder: Option<String> = tx
        .query_row(
            "SELECT channel_id FROM chat_channels \
             WHERE workspace_id = ?1 AND slug = ?2 AND agent_id IS NOT ?3",
            params![workspace_id, slug, agent_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(DomainError::sql_corrupt)?;
    match holder {
        Some(holder) => move_channel_off_slug(tx, workspace_id, &holder, slug),
        None => Ok(()),
    }
}

fn move_channel_off_slug(
    tx: &Transaction<'_>,
    workspace_id: &str,
    channel_id: &str,
    slug: &str,
) -> Result<(), DomainError> {
    let mut attempt = 0;
    let moved = loop {
        let candidate = channel_collision_slug(slug, channel_id, attempt);
        if channel_by_slug(tx, workspace_id, &candidate)?.is_none() {
            break candidate;
        }
        attempt = attempt.saturating_add(1);
    };
    tx.execute(
        "UPDATE chat_channels SET slug = ?3 WHERE workspace_id = ?1 AND channel_id = ?2",
        params![workspace_id, channel_id, moved],
    )
    .map_err(DomainError::sql_persist)?;
    Ok(())
}

fn agent_channel(
    conn: &Connection,
    workspace_id: &str,
    agent_id: &str,
) -> Result<Option<ChatChannel>, DomainError> {
    conn.query_row(
        "SELECT workspace_id, channel_id, name, slug, kind, created_at_ms, updated_at_ms, \
                type, purpose, folder_path, agent_id \
         FROM chat_channels WHERE workspace_id = ?1 AND agent_id = ?2",
        params![workspace_id, agent_id],
        map_channel_row,
    )
    .optional()
    .map_err(DomainError::sql_corrupt)?
    .transpose()
}

fn channel_is_placeholder(
    conn: &Connection,
    workspace_id: &str,
    channel_id: &str,
) -> Result<bool, DomainError> {
    let found: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM chat_channel_placeholders WHERE workspace_id = ?1 AND channel_id = ?2",
            params![workspace_id, channel_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(DomainError::sql_corrupt)?;
    Ok(found.is_some())
}

fn require_channel(
    conn: &Connection,
    workspace_id: &str,
    channel_id: &str,
) -> Result<ChatChannel, DomainError> {
    conn.query_row(
        "SELECT workspace_id, channel_id, name, slug, kind, created_at_ms, updated_at_ms, \
                type, purpose, folder_path, agent_id \
         FROM chat_channels WHERE workspace_id = ?1 AND channel_id = ?2",
        params![workspace_id, channel_id],
        map_channel_row,
    )
    .optional()
    .map_err(DomainError::sql_corrupt)?
    .transpose()?
    .ok_or_else(|| DomainError::chat("channel-not-found", "Chat channel was not found."))
}

fn require_thread(
    conn: &Connection,
    workspace_id: &str,
    thread_id: &str,
) -> Result<ChatThread, DomainError> {
    conn.query_row(
        "SELECT t.workspace_id, t.thread_id, t.title, t.created_at_ms, t.updated_at_ms, \
         t.channel_id, t.linked_object_id, t.linked_path_hint, t.linked_at_ms, t.lane, \
         (SELECT m.body FROM chat_messages m \
          WHERE m.workspace_id = t.workspace_id AND m.thread_id = t.thread_id \
          ORDER BY m.created_at_ms, m.message_id LIMIT 1), \
         EXISTS(SELECT 1 FROM chat_channels c \
           WHERE c.workspace_id = t.workspace_id AND c.channel_id = t.channel_id) \
         FROM chat_threads t WHERE t.workspace_id = ?1 AND t.thread_id = ?2",
        params![workspace_id, thread_id],
        map_thread_row,
    )
    .optional()
    .map_err(DomainError::sql_corrupt)?
    .transpose()?
    .ok_or_else(|| DomainError::chat("thread-not-found", "Chat thread was not found."))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ThreadMessageResolution {
    Present,
    Missing,
    DifferentThread,
}

/// Resolve a workspace-scoped message separately from its thread ownership.
pub fn resolve_thread_message(
    conn: &Connection,
    workspace_id: &str,
    thread_id: &str,
    message_id: &str,
) -> Result<ThreadMessageResolution, DomainError> {
    let found_thread_id: Option<String> = conn
        .query_row(
            "SELECT thread_id FROM chat_messages \
             WHERE workspace_id = ?1 AND message_id = ?2",
            params![workspace_id, message_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(DomainError::sql_corrupt)?;
    Ok(match found_thread_id {
        None => ThreadMessageResolution::Missing,
        Some(found_thread_id) if found_thread_id == thread_id => ThreadMessageResolution::Present,
        Some(_) => ThreadMessageResolution::DifferentThread,
    })
}

/// Whether a message belongs to the named workspace-scoped chat thread.
pub fn thread_has_message(
    conn: &Connection,
    workspace_id: &str,
    thread_id: &str,
    message_id: &str,
) -> Result<bool, DomainError> {
    Ok(
        resolve_thread_message(conn, workspace_id, thread_id, message_id)?
            == ThreadMessageResolution::Present,
    )
}

fn next_message_order(
    conn: &Connection,
    workspace_id: &str,
    thread_id: &str,
) -> Result<i64, DomainError> {
    let max: Option<i64> = conn
        .query_row(
            "SELECT MAX(message_order) FROM chat_messages WHERE workspace_id = ?1 AND thread_id = ?2",
            params![workspace_id, thread_id],
            |r| r.get(0),
        )
        .map_err(DomainError::sql_corrupt)?;
    Ok(max.map(|m| m.saturating_add(1)).unwrap_or(0))
}

fn message_count_for_thread(
    conn: &Connection,
    workspace_id: &str,
    thread_id: &str,
) -> Result<i64, DomainError> {
    conn.query_row(
        "SELECT COUNT(*) FROM chat_messages WHERE workspace_id = ?1 AND thread_id = ?2",
        params![workspace_id, thread_id],
        |r| r.get(0),
    )
    .map_err(DomainError::sql_corrupt)
}

fn read_state_for_thread(
    conn: &Connection,
    workspace_id: &str,
    thread_id: &str,
) -> Result<ChatThreadReadState, DomainError> {
    let row: Option<(i64, i64, i64)> = conn
        .query_row(
            "SELECT last_read_sequence, revision, updated_at_ms FROM chat_thread_read_state \
             WHERE workspace_id = ?1 AND thread_id = ?2",
            params![workspace_id, thread_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .map_err(DomainError::sql_corrupt)?;
    match row {
        None => Ok(ChatThreadReadState {
            workspace_id: workspace_id.to_owned(),
            thread_id: thread_id.to_owned(),
            last_read_sequence: 0,
            revision: 0,
            updated_at_ms: 0,
        }),
        Some((seq, revision, updated)) => {
            if seq < 0 || revision < 0 {
                return Err(DomainError::StateCorrupt {
                    reason: "chat read-state row holds a negative sequence/revision",
                });
            }
            Ok(ChatThreadReadState {
                workspace_id: workspace_id.to_owned(),
                thread_id: thread_id.to_owned(),
                last_read_sequence: seq,
                revision,
                updated_at_ms: updated,
            })
        }
    }
}

fn chat_conversation_revision(
    conn: &Connection,
    workspace_id: &str,
    thread_id: &str,
) -> Result<i64, DomainError> {
    let revision = conn
        .query_row(
            "SELECT content_revision FROM chat_conversation_revisions \
             WHERE workspace_id = ?1 AND thread_id = ?2",
            params![workspace_id, thread_id],
            |row| row.get::<_, i64>(0),
        )
        .optional()
        .map_err(DomainError::sql_corrupt)?
        .unwrap_or(0);
    if !persisted_nonnegative_safe(revision) {
        return Err(DomainError::StateCorrupt {
            reason: "chat conversation revision is invalid",
        });
    }
    Ok(revision)
}

/// Increment one conversation's receiver-local content revision inside the
/// caller's transaction. The first visible mutation creates revision one.
pub fn bump_chat_conversation_revision(
    tx: &Transaction<'_>,
    workspace_id: &str,
    thread_id: &str,
) -> Result<(), DomainError> {
    let current = chat_conversation_revision(tx, workspace_id, thread_id)?;
    let next = current
        .checked_add(1)
        .filter(|value| persisted_nonnegative_safe(*value))
        .ok_or(DomainError::StateCorrupt {
            reason: "chat conversation revision overflowed",
        })?;
    tx.execute(
        "INSERT INTO chat_conversation_revisions \
         (workspace_id, thread_id, content_revision) VALUES (?1, ?2, ?3) \
         ON CONFLICT(workspace_id, thread_id) DO UPDATE SET \
           content_revision = excluded.content_revision",
        params![workspace_id, thread_id, next],
    )
    .map_err(DomainError::sql_persist)?;
    Ok(())
}

fn persist_read_state(
    tx: &Transaction<'_>,
    state: &ChatThreadReadState,
) -> Result<(), DomainError> {
    tx.execute(
        "INSERT INTO chat_thread_read_state \
         (workspace_id, thread_id, last_read_sequence, revision, updated_at_ms) \
         VALUES (?1, ?2, ?3, ?4, ?5) \
         ON CONFLICT(workspace_id, thread_id) DO UPDATE SET \
           last_read_sequence = excluded.last_read_sequence, \
           revision = excluded.revision, updated_at_ms = excluded.updated_at_ms",
        params![
            state.workspace_id,
            state.thread_id,
            state.last_read_sequence,
            state.revision,
            state.updated_at_ms
        ],
    )
    .map_err(DomainError::sql_persist)?;
    Ok(())
}

/// The one cursor writer (`advanceReadCursor`): optional CAS, monotonic, clamped
/// to the real message count, over-count repaired in place (revision unchanged).
fn advance_read_cursor(
    tx: &Transaction<'_>,
    workspace_id: &str,
    thread_id: &str,
    up_to_sequence: i64,
    now_ms: i64,
    expected_revision: Option<i64>,
) -> Result<ChatThreadReadState, DomainError> {
    let mut current = read_state_for_thread(tx, workspace_id, thread_id)?;
    if let Some(expected) = expected_revision
        && expected != current.revision
    {
        return Err(DomainError::chat(
            "read-state-revision-mismatch",
            "Read-state revision is stale.",
        ));
    }
    let message_count = message_count_for_thread(tx, workspace_id, thread_id)?;
    if current.last_read_sequence > message_count {
        // Repair a tampered OVER-COUNT cursor in place; the revision holds and
        // the repair is not an applied advance (updated_at_ms unchanged).
        current.last_read_sequence = message_count;
        persist_read_state(tx, &current)?;
    }
    let target = up_to_sequence.min(message_count);
    if target <= current.last_read_sequence {
        return Ok(current);
    }
    let next = ChatThreadReadState {
        workspace_id: workspace_id.to_owned(),
        thread_id: thread_id.to_owned(),
        last_read_sequence: target,
        revision: current.revision.saturating_add(1),
        updated_at_ms: now_ms,
    };
    persist_read_state(tx, &next)?;
    Ok(next)
}

/// The account whose read places this copy shows. It is `None` until the
/// first open with the owner's replication context records one, and then the
/// workspace's human unread counts read that account's marks.
pub(crate) fn account_read_scope(
    conn: &Connection,
    workspace_id: &str,
) -> Result<Option<String>, DomainError> {
    conn.query_row(
        "SELECT account_user_id FROM chat_account_read_seeds WHERE workspace_id = ?1",
        [workspace_id],
        |row| row.get(0),
    )
    .optional()
    .map_err(DomainError::sql_corrupt)
}

/// Whether a channel is a Group joined from another person's share. Its
/// threads keep local counts. The SQL readers inline the same test.
fn channel_is_joined(
    conn: &Connection,
    workspace_id: &str,
    channel_id: &str,
) -> Result<bool, DomainError> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM chat_channel_wire_ids w \
         JOIN chat_joined_channels j \
           ON j.workspace_id = w.workspace_id AND j.wire_id = w.wire_id \
         WHERE w.workspace_id = ?1 AND w.channel_id = ?2)",
        params![workspace_id, channel_id],
        |row| row.get(0),
    )
    .map_err(DomainError::sql_corrupt)
}

/// The account whose marks decide one channel's reads: the recorded account,
/// unless the channel is a joined Group.
pub(crate) fn account_read_scope_for_channel(
    conn: &Connection,
    workspace_id: &str,
    channel_id: &str,
) -> Result<Option<String>, DomainError> {
    let Some(account) = account_read_scope(conn, workspace_id)? else {
        return Ok(None);
    };
    Ok((!channel_is_joined(conn, workspace_id, channel_id)?).then_some(account))
}

/// A message from the person's other computer is read here too, as the send
/// made it read there. Only a joined Group's thread needs this: elsewhere the
/// account's read mark from that computer already covers it. The cursor stops
/// at the first other person's message still unread here: nothing says the
/// other computer had received it, whatever the two messages' times. A
/// deleted message is never unread, so the cursor moves past it.
pub fn read_own_replicated_message(
    tx: &Transaction<'_>,
    workspace_id: &str,
    thread_id: &str,
    author_kind: &str,
    author_user_id: Option<&str>,
    message_order: i64,
    now_ms: i64,
) -> Result<(), DomainError> {
    if author_kind != "human" {
        return Ok(());
    }
    let Some(author) = author_user_id else {
        return Ok(());
    };
    if account_read_scope(tx, workspace_id)?.as_deref() != Some(author)
        || account_read_scope_for_thread(tx, workspace_id, thread_id)?.is_some()
    {
        return Ok(());
    }
    let read = read_state_for_thread(tx, workspace_id, thread_id)?.last_read_sequence;
    let unread: Option<i64> = tx
        .query_row(
            "SELECT MIN(message_order) FROM chat_messages \
             WHERE workspace_id = ?1 AND thread_id = ?2 \
               AND message_order >= ?3 AND message_order < ?4 \
               AND deleted_at_ms IS NULL \
               AND NOT (author_kind = 'human' AND author_user_id IS ?5)",
            params![workspace_id, thread_id, read, message_order, author],
            |row| row.get(0),
        )
        .map_err(DomainError::sql_corrupt)?;
    let up_to = unread.unwrap_or_else(|| message_order.saturating_add(1));
    advance_read_cursor(tx, workspace_id, thread_id, up_to, now_ms, None).map(|_| ())
}

/// The account whose marks decide one thread's reads. Every reader and writer
/// of a single thread asks here, so a joined Group's thread never takes or
/// shows an account mark.
fn account_read_scope_for_thread(
    conn: &Connection,
    workspace_id: &str,
    thread_id: &str,
) -> Result<Option<String>, DomainError> {
    let channel_id: Option<String> = conn
        .query_row(
            "SELECT channel_id FROM chat_threads WHERE workspace_id = ?1 AND thread_id = ?2",
            params![workspace_id, thread_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(DomainError::sql_corrupt)?
        .flatten();
    match channel_id {
        Some(channel_id) => account_read_scope_for_channel(conn, workspace_id, &channel_id),
        None => account_read_scope(conn, workspace_id),
    }
}

/// The account coordinate that keeps a local count's read set read. The read
/// set is the first `read_count` messages in arrival order. The answer is the
/// newest of them that sorts below every message after them, so no unread
/// message is ever hidden. `None` when nothing qualifies.
fn conservative_read_coordinate(
    conn: &Connection,
    workspace_id: &str,
    thread_id: &str,
    read_count: i64,
) -> Result<Option<(i64, String)>, DomainError> {
    let read_count = read_count.min(message_count_for_thread(conn, workspace_id, thread_id)?);
    if read_count <= 0 {
        return Ok(None);
    }
    let boundary: Option<i64> = conn
        .query_row(
            "SELECT message_order FROM chat_messages \
             WHERE workspace_id = ?1 AND thread_id = ?2 \
             ORDER BY message_order LIMIT 1 OFFSET ?3",
            params![workspace_id, thread_id, read_count - 1],
            |row| row.get(0),
        )
        .optional()
        .map_err(DomainError::sql_corrupt)?;
    let Some(boundary) = boundary else {
        return Ok(None);
    };
    let first_unread: Option<(i64, String)> = conn
        .query_row(
            "SELECT created_at_ms, message_id FROM chat_messages \
             WHERE workspace_id = ?1 AND thread_id = ?2 AND message_order > ?3 \
             ORDER BY created_at_ms, message_id LIMIT 1",
            params![workspace_id, thread_id, boundary],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(DomainError::sql_corrupt)?;
    let (bounded, below_created_at_ms, below_message_id) = match &first_unread {
        Some((created_at_ms, message_id)) => (true, *created_at_ms, message_id.as_str()),
        None => (false, 0, ""),
    };
    conn.query_row(
        "SELECT created_at_ms, message_id FROM chat_messages \
         WHERE workspace_id = ?1 AND thread_id = ?2 AND message_order <= ?3 \
           AND (?4 = 0 OR (created_at_ms, message_id) < (?5, ?6)) \
         ORDER BY created_at_ms DESC, message_id DESC LIMIT 1",
        params![
            workspace_id,
            thread_id,
            boundary,
            bounded,
            below_created_at_ms,
            below_message_id
        ],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )
    .optional()
    .map_err(DomainError::sql_corrupt)
}

/// How many of thread `t`'s deleted messages come after its first
/// `read_count` messages in arrival order. A read count still counts every
/// message, so an unread count takes these off. `message_order` is a
/// message's zero-based arrival position: each insert takes the next one, and
/// a delete keeps its row.
fn deleted_unread_by_count(read_count: &str) -> String {
    format!(
        "(SELECT COUNT(*) FROM chat_messages d \
          WHERE d.workspace_id = t.workspace_id AND d.thread_id = t.thread_id \
            AND d.deleted_at_ms IS NOT NULL \
            AND d.message_order >= {read_count})"
    )
}

/// How many of thread `t`'s deleted messages sort after the account mark `a`.
fn deleted_unread_by_mark() -> &'static str {
    "(SELECT COUNT(*) FROM chat_messages d \
      WHERE d.workspace_id = t.workspace_id AND d.thread_id = t.thread_id \
        AND d.deleted_at_ms IS NOT NULL \
        AND (a.last_read_message_id IS NULL \
          OR (d.created_at_ms, d.message_id) \
             > (a.last_read_created_at_ms, a.last_read_message_id)))"
}

/// An account's place in one thread as the human read projections show it:
/// how many messages come before the earliest unread one in arrival order,
/// and how many are unread. A message is unread when it sorts after the mark,
/// or arrived behind it and has not been read since.
fn account_thread_position(
    conn: &Connection,
    workspace_id: &str,
    account_user_id: &str,
    thread_id: &str,
) -> Result<(i64, i64), DomainError> {
    let (before_first_unread, unread): (i64, i64) = conn
        .query_row(
            &format!(
                "SELECT \
               (SELECT COUNT(*) FROM chat_messages m \
                WHERE m.workspace_id = ?1 AND m.thread_id = ?3 \
                  AND m.message_order < COALESCE({FIRST_LATE_ORDER}, \
                    (SELECT u.message_order FROM chat_messages u \
                     WHERE u.workspace_id = ?1 AND u.thread_id = ?3 \
                       AND u.deleted_at_ms IS NULL \
                       AND (a.last_read_message_id IS NULL \
                         OR (u.created_at_ms, u.message_id) \
                            > (a.last_read_created_at_ms, a.last_read_message_id)) \
                     ORDER BY u.created_at_ms, u.message_id LIMIT 1), \
                    9223372036854775807)), \
               (SELECT COUNT(*) FROM chat_messages m \
                WHERE m.workspace_id = ?1 AND m.thread_id = ?3 \
                  AND (a.last_read_message_id IS NULL \
                    OR (m.created_at_ms, m.message_id) \
                       > (a.last_read_created_at_ms, a.last_read_message_id))) \
               + {LATE_UNREAD_COUNT} \
             FROM (SELECT 1) one \
             LEFT JOIN chat_account_thread_read_state a \
               ON a.workspace_id = ?1 AND a.account_user_id = ?2 AND a.thread_id = ?3"
            ),
            params![workspace_id, account_user_id, thread_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .map_err(DomainError::sql_corrupt)?;
    if !persisted_nonnegative_safe(before_first_unread) || !persisted_nonnegative_safe(unread) {
        return Err(DomainError::StateCorrupt {
            reason: "account read position is corrupt",
        });
    }
    Ok((before_first_unread, unread))
}

/// Whether an account read coordinate names a message in its own thread.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ThreadReadResolution {
    Visible,
    Missing,
    Disallowed,
}

/// Resolve a thread read coordinate. The message must be in the named thread
/// at exactly that time. Any thread kind qualifies, DMs included.
pub fn resolve_thread_read_coordinate(
    conn: &Connection,
    workspace_id: &str,
    thread_id: &str,
    created_at_ms: i64,
    message_id: &str,
) -> Result<ThreadReadResolution, DomainError> {
    let found: Option<(String, i64)> = conn
        .query_row(
            "SELECT thread_id, created_at_ms FROM chat_messages \
             WHERE workspace_id = ?1 AND message_id = ?2",
            params![workspace_id, message_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(DomainError::sql_corrupt)?;
    Ok(match found {
        None => ThreadReadResolution::Missing,
        Some((found_thread_id, found_created_at_ms))
            if found_thread_id == thread_id && found_created_at_ms == created_at_ms =>
        {
            ThreadReadResolution::Visible
        }
        Some(_) => ThreadReadResolution::Disallowed,
    })
}

/// One account read mark as a copy stores it, with the journal coordinate
/// that set it.
#[derive(Debug, Clone, Copy)]
pub struct AccountThreadReadCell<'a> {
    pub workspace_id: &'a str,
    pub account_user_id: &'a str,
    pub thread_id: &'a str,
    pub created_at_ms: i64,
    pub message_id: &'a str,
    pub updated_at_ms: i64,
    pub origin_id: &'a str,
    pub origin_seq: i64,
}

/// Merge an account's read mark in one thread. The later coordinate wins, and
/// the update time and then the origin break a tie, so copies converge in
/// any order. `keeps_late` says whether whoever set the mark names the late
/// messages it reads; only behind such a mark does a late message stay
/// unread. Of two marks at one coordinate, one that names them is enough.
fn merge_account_thread_read(
    tx: &Transaction<'_>,
    cell: &AccountThreadReadCell<'_>,
    keeps_late: bool,
) -> Result<(), DomainError> {
    let named_here: bool = tx
        .query_row(
            "SELECT keeps_late FROM chat_account_thread_read_state \
             WHERE workspace_id = ?1 AND account_user_id = ?2 AND thread_id = ?3 \
               AND last_read_created_at_ms = ?4 AND last_read_message_id = ?5",
            params![
                cell.workspace_id,
                cell.account_user_id,
                cell.thread_id,
                cell.created_at_ms,
                cell.message_id
            ],
            |row| row.get(0),
        )
        .optional()
        .map_err(DomainError::sql_corrupt)?
        .unwrap_or(false);
    let keeps_late = keeps_late || named_here;
    tx.execute(
        "INSERT INTO chat_account_thread_read_state \
             (workspace_id, account_user_id, thread_id, last_read_created_at_ms, \
              last_read_message_id, updated_at_ms, origin_id, origin_seq, keeps_late) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9) \
             ON CONFLICT(workspace_id, account_user_id, thread_id) DO UPDATE SET \
               last_read_created_at_ms = excluded.last_read_created_at_ms, \
               last_read_message_id = excluded.last_read_message_id, \
               updated_at_ms = excluded.updated_at_ms, \
               origin_id = excluded.origin_id, origin_seq = excluded.origin_seq, \
               keeps_late = excluded.keeps_late \
             WHERE (excluded.last_read_created_at_ms, excluded.last_read_message_id, \
                    excluded.updated_at_ms, excluded.origin_id, excluded.origin_seq) > \
                   (last_read_created_at_ms, last_read_message_id, updated_at_ms, \
                    origin_id, origin_seq)",
        params![
            cell.workspace_id,
            cell.account_user_id,
            cell.thread_id,
            cell.created_at_ms,
            cell.message_id,
            cell.updated_at_ms,
            cell.origin_id,
            cell.origin_seq,
            keeps_late
        ],
    )
    .map_err(DomainError::sql_persist)?;
    // A mark that loses the tie still says its coordinate's late messages
    // are named.
    if keeps_late {
        keep_late_messages_behind(
            tx,
            cell.workspace_id,
            cell.account_user_id,
            cell.thread_id,
            (cell.created_at_ms, cell.message_id),
        )?;
    }
    Ok(())
}

/// From now on a message that arrives behind the account's mark stays unread,
/// if the mark is at `place`.
fn keep_late_messages_behind(
    tx: &Transaction<'_>,
    workspace_id: &str,
    account_user_id: &str,
    thread_id: &str,
    place: (i64, &str),
) -> Result<(), DomainError> {
    tx.execute(
        "UPDATE chat_account_thread_read_state SET keeps_late = 1 \
         WHERE workspace_id = ?1 AND account_user_id = ?2 AND thread_id = ?3 \
           AND last_read_created_at_ms = ?4 AND last_read_message_id = ?5 \
           AND keeps_late = 0",
        params![workspace_id, account_user_id, thread_id, place.0, place.1],
    )
    .map_err(DomainError::sql_persist)?;
    Ok(())
}

/// Whether the log already holds a read record for exactly this account,
/// thread, and coordinate, from this copy or another, made by a dohc that
/// names the late messages a read covers. A record this copy refused doesn't
/// count. It reads the record's kind and payload, never an origin sequence.
fn thread_read_journaled(
    tx: &Transaction<'_>,
    workspace_id: &str,
    account_user_id: &str,
    thread_id: &str,
    created_at_ms: i64,
    message_id: &str,
) -> Result<bool, DomainError> {
    let named: Vec<String> = tx
        .prepare_cached(
            "SELECT json_extract(payload_json, '$.lateMessageIds') FROM replication_log \
             WHERE workspace_id = ?1 AND op_kind = 'chat.thread.read.set' \
               AND apply_disposition = 'applied' \
               AND json_extract(payload_json, '$.accountUserId') = ?2 \
               AND json_extract(payload_json, '$.threadId') = ?3 \
               AND json_extract(payload_json, '$.lastReadCreatedAtMs') = ?4 \
               AND json_extract(payload_json, '$.lastReadMessageId') = ?5 \
               AND json_type(payload_json, '$.lateMessageIds') = 'array'",
        )
        .map_err(DomainError::sql_corrupt)?
        .query_map(
            params![
                workspace_id,
                account_user_id,
                thread_id,
                created_at_ms,
                message_id
            ],
            |row| row.get(0),
        )
        .map_err(DomainError::sql_corrupt)?
        .collect::<Result<_, _>>()
        .map_err(DomainError::sql_corrupt)?;
    // An older dohc took a record whatever this field held.
    Ok(named
        .iter()
        .any(|ids| serde_json::from_str::<LateMessageIds>(ids).is_ok()))
}

/// Move an account's mark in one thread forward to `target` on this copy, read
/// the late messages `cover` names, and publish both when `journal` is set.
/// Moving and publishing are separate: a mark stored without a record, for
/// example while signed out, is published by the next authorized mark at the
/// same coordinate. Once a record of the coordinate exists, a repeat writes
/// nothing, unless it reads late messages or every such record came from a
/// dohc that keeps none. A local-only message never names a mark in the account's
/// log, and neither does a late message still unread here: the record names
/// the newest other message at or below the place, and the mark here stays.
/// Answers whether anything was published or the mark moved.
#[allow(clippy::too_many_arguments)]
fn advance_account_thread_read(
    tx: &Transaction<'_>,
    workspace_id: &str,
    account_user_id: &str,
    thread_id: &str,
    target: Option<(i64, String)>,
    cover: LateCover<'_>,
    now_ms: i64,
    journal: bool,
) -> Result<bool, DomainError> {
    let current: Option<((i64, String), i64)> = tx
        .query_row(
            "SELECT last_read_created_at_ms, last_read_message_id, updated_at_ms \
             FROM chat_account_thread_read_state \
             WHERE workspace_id = ?1 AND account_user_id = ?2 AND thread_id = ?3",
            params![workspace_id, account_user_id, thread_id],
            |row| Ok(((row.get(0)?, row.get(1)?), row.get(2)?)),
        )
        .optional()
        .map_err(DomainError::sql_corrupt)?;
    let late_message_ids = late::take_covered_late_messages(
        tx,
        workspace_id,
        account_user_id,
        thread_id,
        cover,
        journal,
    )?;
    let stored = current.as_ref().map(|(place, _)| place);
    let moves = target
        .as_ref()
        .is_some_and(|wanted| stored.is_none_or(|place| place < wanted));
    // Whether the target is the stored mark or past it.
    let reaches = moves || (target.is_some() && target.as_ref() == stored);
    let Some((created_at_ms, message_id)) = (if moves { target } else { stored.cloned() }) else {
        return Ok(false);
    };
    if !reaches && late_message_ids.is_empty() {
        return Ok(false);
    }
    if reaches && !moves {
        // This copy keeps late messages from now on, even when it may not
        // publish: an older dohc may have set the mark.
        keep_late_messages_behind(
            tx,
            workspace_id,
            account_user_id,
            thread_id,
            (created_at_ms, &message_id),
        )?;
    }
    // The newest coordinate at or below the place that the account's other
    // copies can hold. A message written while signed out never leaves this
    // copy, so a mark naming it would never apply there.
    let replicable: Option<(i64, String)> = if journal {
        tx.query_row(
            &format!(
                "SELECT m.created_at_ms, m.message_id FROM chat_messages m \
                 WHERE m.workspace_id = ?1 AND m.thread_id = ?2 AND {LEAVES_THIS_COPY} \
                   AND (m.created_at_ms, m.message_id) <= (?3, ?4) \
                   AND NOT EXISTS (SELECT 1 FROM chat_late_messages l \
                     WHERE l.workspace_id = m.workspace_id AND l.reader_kind = 'account' \
                       AND l.reader_id = ?5 AND l.thread_id = m.thread_id \
                       AND l.message_id = m.message_id) \
                 ORDER BY m.created_at_ms DESC, m.message_id DESC LIMIT 1"
            ),
            params![
                workspace_id,
                thread_id,
                created_at_ms,
                message_id,
                account_user_id
            ],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(DomainError::sql_corrupt)?
    } else {
        None
    };
    // A new target needs no lookup; any other coordinate publishes once.
    let publish = match replicable {
        None => None,
        Some(coordinate) => {
            let at_place = coordinate.0 == created_at_ms && coordinate.1 == message_id;
            (!late_message_ids.is_empty()
                || (at_place && moves)
                || !thread_read_journaled(
                    tx,
                    workspace_id,
                    account_user_id,
                    thread_id,
                    coordinate.0,
                    &coordinate.1,
                )?)
            .then_some((coordinate, at_place))
        }
    };
    if !moves && publish.is_none() {
        return Ok(false);
    }
    // A later update time keeps the stored cell pointing at this write.
    let at_ms = current.as_ref().map_or(now_ms, |(_, updated_at_ms)| {
        now_ms.max(updated_at_ms.saturating_add(1))
    });
    // Each record names a bounded number of late messages, so a read of more
    // writes several at the same coordinate.
    let mut named = late_message_ids.chunks(late::MAX_LATE_MESSAGE_IDS);
    let mut names: &[String] = named.next().unwrap_or_default();
    loop {
        let (origin_id, origin_seq) = local_replication_coordinate(tx, workspace_id, at_ms)?;
        // A record of an earlier coordinate leaves the stored mark as it was.
        if moves || publish.as_ref().is_some_and(|(_, at_place)| *at_place) {
            merge_account_thread_read(
                tx,
                &AccountThreadReadCell {
                    workspace_id,
                    account_user_id,
                    thread_id,
                    created_at_ms,
                    message_id: &message_id,
                    updated_at_ms: at_ms,
                    origin_id: &origin_id,
                    origin_seq,
                },
                true,
            )?;
        }
        let Some(((published_at_ms, published_id), _)) = &publish else {
            break;
        };
        let mut payload = serde_json::json!({
            "accountUserId": account_user_id,
            "threadId": thread_id,
            "lastReadCreatedAtMs": published_at_ms,
            "lastReadMessageId": published_id,
            "atMs": at_ms,
            "lateMessageIds": names,
        });
        payload[OWNER_PRIVATE_MARKER] = serde_json::Value::from(account_user_id);
        insert_local_replication_op(
            tx,
            workspace_id,
            &origin_id,
            origin_seq,
            "chat.thread.read.set",
            &payload,
            at_ms,
        )?;
        match named.next() {
            Some(next) => names = next,
            None => break,
        }
    }
    Ok(true)
}

/// A person's own message is read for them. On a copy that shows an account's
/// read places, it moves that account's mark to the message, and journals it
/// when the message's verified author is that account. A late message still
/// unread stays unread. Another account's message leaves the mark alone.
fn advance_account_read_for_own_message(
    tx: &Transaction<'_>,
    workspace_id: &str,
    thread_id: &str,
    message_id: &str,
    created_at_ms: i64,
    author_user_id: Option<&str>,
    now_ms: i64,
) -> Result<(), DomainError> {
    let Some(account) = account_read_scope_for_thread(tx, workspace_id, thread_id)? else {
        return Ok(());
    };
    if author_user_id.is_some_and(|author| author != account) {
        return Ok(());
    }
    advance_account_thread_read(
        tx,
        workspace_id,
        &account,
        thread_id,
        Some((created_at_ms, message_id.to_owned())),
        LateCover::Nothing,
        now_ms,
        author_user_id == Some(account.as_str()),
    )?;
    Ok(())
}

/// Following is implicit: the person who posts, comments, or reacts in a
/// thread follows it from then on. Writes the same LWW cell `set_follow`
/// does and journals it so the follow reaches the person's other devices.
/// A row that already says `following` is left alone, so an explicit
/// unfollow later still wins on its own clock. Only a relay identity can
/// follow: a local-only author has no feed owner to follow as.
pub(crate) fn follow_thread_implicitly(
    tx: &Transaction<'_>,
    workspace_id: &str,
    owner_user_id: &str,
    thread_id: &str,
    now_ms: i64,
) -> Result<(), DomainError> {
    let owner_user_id = normalize_feed_identity(owner_user_id, "Feed owner")?;
    let existing: Option<String> = tx
        .query_row(
            "SELECT state FROM chat_follows \
             WHERE workspace_id = ?1 AND owner_user_id = ?2 \
               AND target_kind = 'thread' AND target_id = ?3",
            params![workspace_id, owner_user_id, thread_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(DomainError::sql_corrupt)?;
    if existing.is_some() {
        // Following already, or unfollowed on purpose: either way, the
        // person's own choice stands.
        return Ok(());
    }
    let input = SetFollow {
        workspace_id: workspace_id.to_owned(),
        owner_user_id: owner_user_id.clone(),
        replication_owner_user_id: Some(owner_user_id.clone()),
        target_kind: FollowTargetKind::Thread,
        target_id: thread_id.to_owned(),
        state: FollowState::Following,
        now_ms,
    };
    let (origin_id, origin_seq) = local_replication_coordinate(tx, workspace_id, now_ms)?;
    upsert_follow_lww(tx, &input, now_ms, &origin_id, origin_seq)?;
    insert_local_replication_op(
        tx,
        workspace_id,
        &origin_id,
        origin_seq,
        "chat.follow.set",
        &serde_json::json!({
            "ownerUserId": owner_user_id,
            "targetKind": "thread",
            "targetId": thread_id,
            "state": "following",
            "atMs": now_ms,
        }),
        now_ms,
    )?;
    Ok(())
}

fn upsert_follow_lww(
    tx: &Transaction<'_>,
    input: &SetFollow,
    at_ms: i64,
    origin_id: &str,
    origin_seq: i64,
) -> Result<(), DomainError> {
    tx.execute(
        "INSERT INTO chat_follows \
         (workspace_id, owner_user_id, target_kind, target_id, state, updated_at_ms, \
          origin_id, origin_seq) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8) \
         ON CONFLICT(workspace_id, owner_user_id, target_kind, target_id) DO UPDATE SET \
           state = excluded.state, updated_at_ms = excluded.updated_at_ms, \
           origin_id = excluded.origin_id, origin_seq = excluded.origin_seq \
         WHERE excluded.updated_at_ms > chat_follows.updated_at_ms \
            OR (excluded.updated_at_ms = chat_follows.updated_at_ms \
                AND (CASE excluded.state WHEN 'unfollowed' THEN 1 ELSE 0 END) > \
                    (CASE chat_follows.state WHEN 'unfollowed' THEN 1 ELSE 0 END)) \
            OR (excluded.updated_at_ms = chat_follows.updated_at_ms \
                AND excluded.state = chat_follows.state \
                AND (excluded.origin_id > chat_follows.origin_id \
                  OR (excluded.origin_id = chat_follows.origin_id \
                      AND excluded.origin_seq > chat_follows.origin_seq)))",
        params![
            input.workspace_id,
            input.owner_user_id,
            input.target_kind.as_str(),
            input.target_id,
            input.state.as_str(),
            at_ms,
            origin_id,
            origin_seq
        ],
    )
    .map_err(DomainError::sql_persist)?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn upsert_decision_lww(
    tx: &Transaction<'_>,
    workspace_id: &str,
    thread_id: &str,
    message_id: &str,
    state: ChatDecisionState,
    resolved_by_message_id: Option<&str>,
    options: &[String],
    option_details: &[Option<String>],
    chosen_option: Option<&str>,
    at_ms: i64,
    origin_id: &str,
    origin_seq: i64,
) -> Result<bool, DomainError> {
    let options_json = encode_poll_options(options);
    let option_details_json = encode_poll_option_details(option_details);
    let updated = tx.execute(
        "INSERT INTO chat_decisions \
         (workspace_id,thread_id,message_id,state,resolved_by_message_id,at_ms,origin_id,origin_seq, \
          options_json,chosen_option,option_details_json) \
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11) \
         ON CONFLICT(workspace_id,message_id) DO UPDATE SET \
           thread_id=excluded.thread_id,state=excluded.state,\
           resolved_by_message_id=excluded.resolved_by_message_id,at_ms=excluded.at_ms,\
           origin_id=excluded.origin_id,origin_seq=excluded.origin_seq,\
           options_json=excluded.options_json,chosen_option=excluded.chosen_option,\
           option_details_json=excluded.option_details_json \
         WHERE excluded.at_ms > chat_decisions.at_ms \
            OR (excluded.at_ms = chat_decisions.at_ms AND \
                (CASE excluded.state WHEN 'resolved' THEN 1 ELSE 0 END) > \
                (CASE chat_decisions.state WHEN 'resolved' THEN 1 ELSE 0 END)) \
            OR (excluded.at_ms = chat_decisions.at_ms \
                AND excluded.state = chat_decisions.state \
                AND (excluded.origin_id > chat_decisions.origin_id OR \
                     (excluded.origin_id = chat_decisions.origin_id \
                      AND excluded.origin_seq > chat_decisions.origin_seq)))",
        params![
            workspace_id,
            thread_id,
            message_id,
            state.as_str(),
            resolved_by_message_id,
            at_ms,
            origin_id,
            origin_seq,
            options_json,
            chosen_option,
            option_details_json
        ],
    )
    .map_err(DomainError::sql_persist)?;
    Ok(updated > 0)
}

/// A poll's choices on disk: a JSON array, or null for a bare question.
pub fn encode_poll_options(options: &[String]) -> Option<String> {
    if options.is_empty() {
        None
    } else {
        Some(serde_json::to_string(options).expect("strings encode"))
    }
}

pub fn decode_poll_options(raw: Option<&str>) -> Result<Vec<String>, DomainError> {
    match raw {
        None => Ok(Vec::new()),
        Some(raw) => {
            serde_json::from_str::<Vec<String>>(raw).map_err(|_| DomainError::StateCorrupt {
                reason: "chat decision options are corrupt",
            })
        }
    }
}

/// Trim and bound a poll's choices: at most twelve, each one line of at
/// most 200 characters, none empty, none repeated.
pub fn normalize_poll_options(options: &[String]) -> Result<Vec<String>, DomainError> {
    if options.len() > MAX_POLL_OPTIONS {
        return Err(DomainError::chat(
            "invalid-poll-options",
            "A poll has at most twelve choices.",
        ));
    }
    let mut out: Vec<String> = Vec::with_capacity(options.len());
    for raw in options {
        let option = raw.trim();
        if option.is_empty()
            || option.encode_utf16().count() > MAX_POLL_OPTION_CHARS
            || option.contains(['\n', '\r'])
        {
            return Err(DomainError::chat(
                "invalid-poll-options",
                "Each choice is one line of at most 200 characters.",
            ));
        }
        if out.iter().any(|seen| seen == option) {
            return Err(DomainError::chat(
                "invalid-poll-options",
                "Each choice appears once.",
            ));
        }
        out.push(option.to_owned());
    }
    Ok(out)
}

/// Trim and bound a poll's explanations: none without choices, one entry per
/// choice, each one line of at most 300 characters. A blank entry is none,
/// and a poll whose entries are all none has none.
pub fn normalize_poll_option_details(
    options: &[String],
    details: &[Option<String>],
) -> Result<Vec<Option<String>>, DomainError> {
    if details.is_empty() {
        return Ok(Vec::new());
    }
    if details.len() != options.len() {
        return Err(DomainError::chat(
            "invalid-poll-options",
            "Give one explanation per choice, or none.",
        ));
    }
    let mut out = Vec::with_capacity(details.len());
    for raw in details {
        let detail = raw
            .as_deref()
            .map(str::trim)
            .filter(|detail| !detail.is_empty());
        if let Some(detail) = detail
            && (detail.encode_utf16().count() > MAX_POLL_OPTION_DETAIL_CHARS
                || detail.contains(['\n', '\r']))
        {
            return Err(DomainError::chat(
                "invalid-poll-options",
                "Each explanation is one line of at most 300 characters.",
            ));
        }
        out.push(detail.map(str::to_owned));
    }
    if out.iter().all(Option::is_none) {
        out.clear();
    }
    Ok(out)
}

fn poll_fingerprint(options: &[String], details: &[Option<String>]) -> String {
    let mut fingerprint = options.join("\u{0}");
    if !details.is_empty() {
        fingerprint.push('\u{1}');
        fingerprint.push_str(&serde_json::to_string(details).expect("strings encode"));
    }
    fingerprint
}

/// A poll's explanations on disk: a JSON array beside its choices, or null.
pub fn encode_poll_option_details(details: &[Option<String>]) -> Option<String> {
    (!details.is_empty()).then(|| serde_json::to_string(details).expect("strings encode"))
}

pub fn decode_poll_option_details(raw: Option<&str>) -> Result<Vec<Option<String>>, DomainError> {
    raw.map_or(Ok(Vec::new()), |raw| {
        serde_json::from_str(raw).map_err(|_| DomainError::StateCorrupt {
            reason: "chat decision option details are corrupt",
        })
    })
}

/// A poll answer may pick one of its choices or omit `chosen_option` for a
/// free-form reply or decline. A bare question takes no choice.
fn validate_chosen_option(
    options: &[String],
    chosen: Option<&str>,
) -> Result<Option<String>, DomainError> {
    match (options.is_empty(), chosen.map(str::trim)) {
        (_, None) | (_, Some("")) => Ok(None),
        (true, Some(_)) => Err(DomainError::chat(
            "invalid-poll-choice",
            "This question has no choices to pick from.",
        )),
        (false, Some(value)) => {
            if options.iter().any(|option| option == value) {
                Ok(Some(value.to_owned()))
            } else {
                Err(DomainError::chat(
                    "invalid-poll-choice",
                    "Pick one of the poll's choices.",
                ))
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn journal_decision_set(
    tx: &Transaction<'_>,
    workspace_id: &str,
    thread_id: &str,
    message_id: &str,
    state: ChatDecisionState,
    resolved_by_message_id: Option<&str>,
    options: &[String],
    option_details: &[Option<String>],
    chosen_option: Option<&str>,
    at_ms: i64,
) -> Result<(), DomainError> {
    let (origin_id, origin_seq) = local_replication_coordinate(tx, workspace_id, at_ms)?;
    let updated = upsert_decision_lww(
        tx,
        workspace_id,
        thread_id,
        message_id,
        state,
        resolved_by_message_id,
        options,
        option_details,
        chosen_option,
        at_ms,
        &origin_id,
        origin_seq,
    )?;
    if updated {
        bump_chat_conversation_revision(tx, workspace_id, thread_id)?;
    }
    if relay_log_has_authored_message(tx, workspace_id, thread_id, message_id)? {
        let mut payload = serde_json::json!({
            "threadId": thread_id,
            "messageId": message_id,
            "state": state.as_str(),
            "atMs": at_ms,
        });
        if !options.is_empty() {
            payload["options"] = serde_json::json!(options);
        }
        if state == ChatDecisionState::Open && !option_details.is_empty() {
            payload["optionDetails"] = serde_json::json!(option_details);
        }
        if let Some(chosen) = chosen_option {
            payload["chosenOption"] = serde_json::json!(chosen);
        }
        if let Some(resolver) = resolved_by_message_id
            && relay_log_has_authored_message(tx, workspace_id, thread_id, resolver)?
        {
            payload
                .as_object_mut()
                .expect("decision payload is an object")
                .insert(
                    "resolvedByMessageId".to_owned(),
                    serde_json::json!(resolver),
                );
        }
        insert_local_replication_op(
            tx,
            workspace_id,
            &origin_id,
            origin_seq,
            "chat.decision.set",
            &payload,
            at_ms,
        )?;
    }
    Ok(())
}

fn relay_log_has_local_thread_structure(
    tx: &Transaction<'_>,
    workspace_id: &str,
    thread_id: &str,
) -> Result<bool, DomainError> {
    tx.query_row(
        "SELECT EXISTS( \
           SELECT 1 FROM sync_identity AS identity \
           JOIN replication_log AS operation \
             ON operation.workspace_id = identity.workspace_id \
            AND operation.origin_id = identity.origin_id \
            AND operation.imported = 0 \
            AND operation.op_kind = 'chat.thread.create' \
            AND json_extract(operation.payload_json, '$.threadId') = ?2 \
           WHERE identity.workspace_id = ?1)",
        params![workspace_id, thread_id],
        |row| row.get(0),
    )
    .map_err(DomainError::sql_corrupt)
}

fn relay_log_has_authored_message(
    tx: &Transaction<'_>,
    workspace_id: &str,
    thread_id: &str,
    message_id: &str,
) -> Result<bool, DomainError> {
    // Terminally refused imports remain in replication_log without a projection.
    // Bind the log row to the current authored message before exporting derived state.
    tx.query_row(
        "SELECT EXISTS( \
           SELECT 1 FROM chat_messages AS message \
           JOIN replication_log AS operation \
             ON operation.workspace_id = message.workspace_id \
            AND operation.op_kind = 'chat.message.append' \
            AND json_extract(operation.payload_json, '$.threadId') = message.thread_id \
            AND json_extract(operation.payload_json, '$.messageId') = message.message_id \
            AND json_extract(operation.payload_json, '$.authorUserId') = message.author_user_id \
           WHERE message.workspace_id = ?1 \
             AND message.thread_id = ?2 \
             AND message.message_id = ?3 \
             AND message.author_user_id IS NOT NULL)",
        params![workspace_id, thread_id, message_id],
        |row| row.get(0),
    )
    .map_err(DomainError::sql_corrupt)
}

/// One thread row as the export path reads it: title, created_at_ms,
/// channel_id, linked_object_id, linked_path_hint, linked_at_ms, lane.
type ThreadStructureRow = (
    String,
    i64,
    Option<String>,
    Option<String>,
    Option<String>,
    Option<i64>,
    String,
);

fn ensure_thread_structure_exported(
    tx: &Transaction<'_>,
    workspace_id: &str,
    thread_id: &str,
    recorded_at_ms: i64,
    claims: &mut Vec<crate::AutomationClaim>,
) -> Result<(), DomainError> {
    // Imported refusals remain in replication_log, and imported valid rows
    // carry another origin. Mint this structure once on the current local
    // origin so every local message stream orders thread.create before use.
    if relay_log_has_local_thread_structure(tx, workspace_id, thread_id)? {
        return Ok(());
    }

    let (title, created_at_ms, channel_id, linked_object_id, linked_path_hint, linked_at_ms, lane): ThreadStructureRow =
        tx
        .query_row(
            "SELECT title, created_at_ms, channel_id, linked_object_id, \
                    linked_path_hint, linked_at_ms, lane \
             FROM chat_threads WHERE workspace_id = ?1 AND thread_id = ?2",
            params![workspace_id, thread_id],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                    row.get(6)?,
                ))
            },
        )
        .map_err(DomainError::sql_corrupt)?;

    let mut payload = serde_json::json!({
        "threadId": thread_id,
        "title": title,
        "createdAtMs": created_at_ms,
        "lane": lane,
    });
    let payload_object = payload
        .as_object_mut()
        .expect("thread payload is an object");
    if let Some(channel_id) = channel_id {
        let channel = require_channel(tx, workspace_id, &channel_id)?;
        let channel_wire_id = wire_id_for_channel_id(tx, workspace_id, &channel_id)?;
        if !is_replicated_channel_slug(&channel.slug)
            || channel_wire_id
                .as_deref()
                .is_some_and(|wire_id| !is_bounded_replicated_chat_id(wire_id, 256))
        {
            return Err(DomainError::StateCorrupt {
                reason: "chat channel identity cannot be replicated",
            });
        }
        // Peers know an agent's chat by its agent's slug, whatever it is here.
        let channel_slug = match channel.agent_id.as_deref() {
            Some(agent_id) => agent_channel_slug(agent_id),
            None => channel.slug.clone(),
        };
        payload_object.insert("channelSlug".to_owned(), serde_json::json!(channel_slug));
        if let Some(channel_wire_id) = channel_wire_id {
            payload_object.insert(
                "channelWireId".to_owned(),
                serde_json::json!(channel_wire_id),
            );
            // The owner's other computers learn that this Group was joined
            // from someone else's share only from this record, so they keep
            // local counts there too. A share's filter drops the field.
            if channel_is_joined(tx, workspace_id, &channel_id)? {
                payload_object.insert("channelJoined".to_owned(), serde_json::json!(true));
            }
        }
    } else {
        let linked_object_id = linked_object_id.ok_or(DomainError::StateCorrupt {
            reason: "chat thread has no replication owner",
        })?;
        let linked_at_ms = linked_at_ms.ok_or(DomainError::StateCorrupt {
            reason: "chat thread has no replication timestamp",
        })?;
        payload_object.insert(
            "linkedObjectId".to_owned(),
            serde_json::json!(linked_object_id),
        );
        payload_object.insert("linkedAtMs".to_owned(), serde_json::json!(linked_at_ms));
        if let Some(linked_path_hint) = linked_path_hint {
            payload_object.insert(
                "linkedPathHint".to_owned(),
                serde_json::json!(linked_path_hint),
            );
        }
    }
    journal_local_op_in_tx(
        tx,
        workspace_id,
        "chat.thread.create",
        &payload,
        recorded_at_ms,
        claims,
    )
}

/// Return the local origin and the next sequence from the replication journal.
/// This is deliberately transaction-local: the LWW register must store the
/// exact coordinate that a local replication op would use, and RPC callers
/// must never be able to forge either half of it (`ensureOriginId` /
/// `nextOriginSeq`). SQLite supplies the random bytes so the domain needs no
/// caller-controlled or process-global identity seam.
///
/// A session host's hosted replica holds no chat: the relay accepts only its
/// hosted documents' writes, and its sequences come from `hosted_replicas`.
fn local_replication_coordinate(
    tx: &Transaction<'_>,
    workspace_id: &str,
    now_ms: i64,
) -> Result<(String, i64), DomainError> {
    let hosted: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM hosted_replicas WHERE workspace_id = ?1)",
            [workspace_id],
            |row| row.get(0),
        )
        .map_err(DomainError::sql_corrupt)?;
    if hosted {
        return Err(DomainError::InvalidInput {
            reason: crate::HOSTED_REPLICA_WRITE_REFUSED,
        });
    }
    tx.execute(
        "INSERT OR IGNORE INTO sync_identity \
         (workspace_id, origin_id, replication_epoch, stream_identity, created_at_ms, claim_state) \
         VALUES (?1, 'origin_' || lower(hex(randomblob(16))), \
                 'epoch_' || lower(hex(randomblob(16))), \
                 'stream_' || lower(hex(randomblob(16))), ?2, 'pending')",
        params![workspace_id, now_ms],
    )
    .map_err(DomainError::sql_persist)?;
    let origin_id: String = tx
        .query_row(
            "SELECT origin_id FROM sync_identity WHERE workspace_id = ?1",
            [workspace_id],
            |row| row.get(0),
        )
        .map_err(DomainError::sql_corrupt)?;
    let previous: i64 = tx
        .query_row(
            "SELECT COALESCE(MAX(origin_seq), -1) FROM replication_log \
             WHERE workspace_id = ?1 AND origin_id = ?2",
            params![workspace_id, origin_id],
            |row| row.get(0),
        )
        .map_err(DomainError::sql_corrupt)?;
    let origin_seq = previous.checked_add(1).ok_or(DomainError::StateCorrupt {
        reason: "local replication origin sequence overflowed",
    })?;
    if origin_seq < 0 {
        return Err(DomainError::StateCorrupt {
            reason: "local replication origin sequence is corrupt",
        });
    }
    Ok((origin_id, origin_seq))
}

/// Consume a locally allocated LWW coordinate in the relay-visible log inside
/// the same transaction as the register update and compatibility journal row.
fn insert_local_replication_op(
    tx: &Transaction<'_>,
    workspace_id: &str,
    origin_id: &str,
    origin_seq: i64,
    op_kind: &str,
    payload: &serde_json::Value,
    recorded_at_ms: i64,
) -> Result<(), DomainError> {
    tx.execute(
        "INSERT INTO replication_log \
         (workspace_id, origin_id, origin_seq, op_kind, payload_json, recorded_at_ms, imported) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0)",
        params![
            workspace_id,
            origin_id,
            origin_seq,
            op_kind,
            payload.to_string(),
            recorded_at_ms
        ],
    )
    .map_err(DomainError::sql_persist)?;
    Ok(())
}

/// Allocate and insert an ordinary relay-visible local op in the caller's
/// transaction. Unlike the receiver-private follow/read registers, core chat
/// creates are always exported. A parked message the op releases adds its
/// Group automation claims to `claims`.
fn journal_local_op_in_tx(
    tx: &Transaction<'_>,
    workspace_id: &str,
    op_kind: &str,
    payload: &serde_json::Value,
    recorded_at_ms: i64,
    claims: &mut Vec<crate::AutomationClaim>,
) -> Result<(), DomainError> {
    let (origin_id, origin_seq) = local_replication_coordinate(tx, workspace_id, recorded_at_ms)?;
    insert_local_replication_op(
        tx,
        workspace_id,
        &origin_id,
        origin_seq,
        op_kind,
        payload,
        recorded_at_ms,
    )?;
    let replay = replay_pending_chat_coordinates_for_change(tx, workspace_id, op_kind, payload)?;
    claims.extend(replay.automation_claims);
    Ok(())
}

fn require_feed_read_state(
    conn: &Connection,
    workspace_id: &str,
    owner_user_id: &str,
) -> Result<ChatFeedReadState, DomainError> {
    conn.query_row(
        "SELECT workspace_id, owner_user_id, last_seen_created_at_ms, \
                last_seen_message_id, updated_at_ms \
         FROM chat_feed_read_state WHERE workspace_id = ?1 AND owner_user_id = ?2",
        params![workspace_id, owner_user_id],
        |row| {
            Ok(ChatFeedReadState {
                workspace_id: row.get(0)?,
                owner_user_id: row.get(1)?,
                last_seen_created_at_ms: row.get(2)?,
                last_seen_message_id: row.get(3)?,
                updated_at_ms: row.get(4)?,
            })
        },
    )
    .optional()
    .map_err(DomainError::sql_corrupt)?
    .ok_or(DomainError::StateCorrupt {
        reason: "feed read-state upsert left no row",
    })
}

fn require_follow(
    conn: &Connection,
    workspace_id: &str,
    owner_user_id: &str,
    target_kind: FollowTargetKind,
    target_id: &str,
) -> Result<ChatFollow, DomainError> {
    conn.query_row(
        "SELECT owner_user_id, target_kind, target_id, state, updated_at_ms, origin_id, origin_seq \
         FROM chat_follows WHERE workspace_id = ?1 AND owner_user_id = ?2 \
           AND target_kind = ?3 AND target_id = ?4",
        params![workspace_id, owner_user_id, target_kind.as_str(), target_id],
        map_follow_row,
    )
    .optional()
    .map_err(DomainError::sql_corrupt)?
    .transpose()?
    .ok_or(DomainError::StateCorrupt {
        reason: "follow upsert left no row",
    })
}

fn queue_bookmark_generation(
    tx: &Transaction<'_>,
    workspace_id: &str,
    bookmark_id: &str,
    now_ms: i64,
) -> Result<(), DomainError> {
    let changed = tx
        .execute(
            "UPDATE chat_bookmark_outbox \
             SET generation = generation + 1, projection_state = 'pending', \
                 failure_reason = NULL, updated_at_ms = ?3 \
             WHERE workspace_id = ?1 AND bookmark_id = ?2",
            params![workspace_id, bookmark_id, now_ms],
        )
        .map_err(DomainError::sql_persist)?;
    if changed != 1 {
        return Err(DomainError::StateCorrupt {
            reason: "bookmark outbox generation bump matched no row",
        });
    }
    Ok(())
}

fn require_bookmark(
    conn: &Connection,
    workspace_id: &str,
    owner_user_id: &str,
    bookmark_id: &str,
) -> Result<ChatBookmark, DomainError> {
    conn.query_row(
        &format!(
            "{BOOKMARK_SELECT} WHERE b.workspace_id = ?1 AND b.owner_user_id = ?2 \
             AND b.bookmark_id = ?3"
        ),
        params![workspace_id, owner_user_id, bookmark_id],
        map_bookmark_row,
    )
    .optional()
    .map_err(DomainError::sql_corrupt)?
    .transpose()?
    .ok_or_else(|| DomainError::chat("invalid-bookmark-target", "Bookmark was not found."))
}

/// [`require_message`] without attachments, for pages that batch-hydrate
/// afterward ([`hydrate_attachments_for_messages`]).
fn require_message_row(
    conn: &Connection,
    workspace_id: &str,
    message_id: &str,
) -> Result<ChatMessage, DomainError> {
    message_by_id(conn, workspace_id, message_id)?
        .ok_or_else(|| DomainError::chat("message-not-found", "Chat message was not found."))
}

fn require_message(
    conn: &Connection,
    workspace_id: &str,
    message_id: &str,
) -> Result<ChatMessage, DomainError> {
    let mut message = require_message_row(conn, workspace_id, message_id)?;
    message.attachments =
        attachments_for_message(conn, workspace_id, &message.thread_id, &message.message_id)?;
    Ok(message)
}

fn require_decision(
    conn: &Connection,
    workspace_id: &str,
    thread_id: &str,
    message_id: &str,
) -> Result<ChatDecision, DomainError> {
    conn.query_row(
        "SELECT thread_id, message_id, state, resolved_by_message_id, at_ms, \
                options_json, chosen_option, option_details_json \
         FROM chat_decisions WHERE workspace_id = ?1 AND thread_id = ?2 AND message_id = ?3",
        params![workspace_id, thread_id, message_id],
        map_decision_row,
    )
    .optional()
    .map_err(DomainError::sql_corrupt)?
    .transpose()?
    .ok_or_else(|| DomainError::chat("decision-not-found", "Chat decision was not found."))
}

fn agent_read_state_for_thread(
    conn: &Connection,
    workspace_id: &str,
    reader: &str,
    thread_id: &str,
) -> Result<ChatAgentReadState, DomainError> {
    let row = conn
        .query_row(
            "SELECT last_read_created_at_ms, last_read_message_id, revision, updated_at_ms \
             FROM chat_agent_read_state \
             WHERE workspace_id = ?1 AND agent_id = ?2 AND thread_id = ?3",
            params![workspace_id, reader, thread_id],
            |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, i64>(2)?,
                    row.get::<_, i64>(3)?,
                ))
            },
        )
        .optional()
        .map_err(DomainError::sql_corrupt)?;
    let Some((created_at_ms, message_id, revision, updated_at_ms)) = row else {
        return Ok(ChatAgentReadState {
            workspace_id: workspace_id.to_owned(),
            thread_id: thread_id.to_owned(),
            last_read_created_at_ms: 0,
            last_read_message_id: String::new(),
            revision: 0,
            updated_at_ms: 0,
        });
    };
    if !persisted_safe_integer(created_at_ms)
        || !persisted_nonnegative_safe(revision)
        || !persisted_nonnegative_safe(updated_at_ms)
    {
        return Err(dispatch_corrupt());
    }
    Ok(ChatAgentReadState {
        workspace_id: workspace_id.to_owned(),
        thread_id: thread_id.to_owned(),
        last_read_created_at_ms: created_at_ms,
        last_read_message_id: message_id,
        revision,
        updated_at_ms,
    })
}

/// The message row without attachments; callers batch-hydrate afterward
/// ([`hydrate_attachments_for_messages`]).
fn message_by_id(
    conn: &Connection,
    workspace_id: &str,
    message_id: &str,
) -> Result<Option<ChatMessage>, DomainError> {
    conn.query_row(
        "SELECT workspace_id, thread_id, message_order, message_id, author_kind, \
         author_display_name, author_user_id, parent_message_id, origin, body, created_at_ms, author_owner_display_name, \
         automation_id, chain_depth, author_actor_key, link_grant_id, link_principal_id, author_agent_id, author_reported, agent_connection_id, work, deleted_at_ms \
         FROM chat_messages WHERE workspace_id = ?1 AND message_id = ?2",
        params![workspace_id, message_id],
        map_message_row,
    )
    .optional()
    .map_err(DomainError::sql_corrupt)?
    .transpose()
}

/// The thread's opening-message row without attachments; callers batch-hydrate
/// afterward ([`hydrate_attachments_for_messages`]).
fn first_message_for_thread(
    conn: &Connection,
    workspace_id: &str,
    thread_id: &str,
) -> Result<Option<ChatMessage>, DomainError> {
    conn.query_row(
        "SELECT workspace_id, thread_id, message_order, message_id, author_kind, \
         author_display_name, author_user_id, parent_message_id, origin, body, created_at_ms, author_owner_display_name, \
         automation_id, chain_depth, author_actor_key, link_grant_id, link_principal_id, author_agent_id, author_reported, agent_connection_id, work, deleted_at_ms \
         FROM chat_messages WHERE workspace_id = ?1 AND thread_id = ?2 \
         ORDER BY created_at_ms, message_id LIMIT 1",
        params![workspace_id, thread_id],
        map_message_row,
    )
    .optional()
    .map_err(DomainError::sql_corrupt)?
    .transpose()
}

fn active_follow_exists(
    conn: &Connection,
    workspace_id: &str,
    owner_user_id: &str,
    target_kind: FollowTargetKind,
    target_id: &str,
) -> Result<bool, DomainError> {
    conn.query_row(
        "SELECT 1 FROM chat_follows WHERE workspace_id = ?1 AND owner_user_id = ?2 \
         AND target_kind = ?3 AND target_id = ?4 AND state = 'following' LIMIT 1",
        params![workspace_id, owner_user_id, target_kind.as_str(), target_id],
        |_| Ok(()),
    )
    .optional()
    .map(|row| row.is_some())
    .map_err(DomainError::sql_corrupt)
}

/// Look up a prior request's payload hash in the exactly-once ledger
/// (`engine_requests`), mirroring the versioning domain's idempotency seam.
fn lookup_request(conn: &Connection, request_id: &str) -> Result<Option<String>, DomainError> {
    conn.query_row(
        "SELECT payload_hash FROM engine_requests WHERE request_id = ?1",
        params![request_id],
        |row| row.get(0),
    )
    .optional()
    .map_err(DomainError::sql_corrupt)
}

fn lookup_request_result(
    conn: &Connection,
    request_id: &str,
) -> Result<Option<(String, i64)>, DomainError> {
    conn.query_row(
        "SELECT payload_hash, result_seq FROM engine_requests WHERE request_id = ?1",
        params![request_id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )
    .optional()
    .map_err(DomainError::sql_corrupt)
}

fn record_request_result(
    tx: &Transaction<'_>,
    request_id: &str,
    payload_hash: &str,
    result_seq: i64,
    now_ms: i64,
) -> Result<(), DomainError> {
    tx.execute(
        "INSERT INTO engine_requests \
         (request_id, payload_hash, result_seq, committed_at, kind) \
         VALUES (?1, ?2, ?3, ?4, 'chat')",
        params![request_id, payload_hash, result_seq, now_ms],
    )
    .map_err(DomainError::sql_persist)?;
    Ok(())
}

/// Record the idempotency-ledger row in the same transaction as the mutation, so
/// a committed retry replays to the recorded result exactly-once. `result_seq`
/// is unused by chat replays (the result is rebuilt from the durable rows by
/// their caller-supplied ids), stored as 0.
fn record_request(
    tx: &Transaction<'_>,
    request_id: Option<&str>,
    payload_hash: &str,
    now_ms: i64,
) -> Result<(), DomainError> {
    if let Some(request_id) = request_id {
        // -1 keeps chat rows outside the moment-order domain entirely:
        // versioned rows carry result_seq = moment_order (orders start at 1,
        // `next_moment_order` is MAX+1) and rollback deletes by that value,
        // so a sentinel that can never equal an order is immune by
        // construction, not by the current numbering convention.
        tx.execute(
            "INSERT INTO engine_requests \
             (request_id, payload_hash, result_seq, committed_at, kind) \
             VALUES (?1, ?2, -1, ?3, 'chat')",
            params![request_id, payload_hash, now_ms],
        )
        .map_err(DomainError::sql_persist)?;
    }
    Ok(())
}

fn mention_backfill_marker_id(workspace_id: &str) -> String {
    format!(
        "dohc:chat-mention-backfill:{}",
        hash_fields(&[workspace_id.as_bytes()])
    )
}

fn map_channel_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Result<ChatChannel, DomainError>> {
    let workspace_id: String = row.get(0)?;
    let channel_id: String = row.get(1)?;
    let name: String = row.get(2)?;
    let slug: String = row.get(3)?;
    let kind_str: String = row.get(4)?;
    let created_at_ms: i64 = row.get(5)?;
    let updated_at_ms: i64 = row.get(6)?;
    let type_str: String = row.get(7)?;
    let purpose: String = row.get(8)?;
    let folder_path: Option<String> = row.get(9)?;
    let agent_id: Option<String> = row.get(10)?;
    Ok(ChatChannelKind::from_db(&kind_str).and_then(|kind| {
        let channel_type = ChatChannelType::from_db(&type_str)?;
        Ok(ChatChannel {
            workspace_id,
            channel_id,
            name,
            slug,
            kind,
            group: ChannelGroup {
                channel_type,
                purpose,
                folder_path,
            },
            agent_id,
            created_at_ms,
            updated_at_ms,
        })
    }))
}

/// Column layout every thread select shares: 0..=8 the row, 9 `lane`,
/// 10 the opening body, 11 whether the owning channel exists. Callers
/// that add aggregates start at 12.
fn map_thread_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Result<ChatThread, DomainError>> {
    let stored_title: String = row.get(2)?;
    let lane_str: String = row.get(9)?;
    let first_body: Option<String> = row.get(10)?;
    let mut channel_id: Option<String> = row.get(5)?;
    let mut linked_object_id: Option<String> = row.get(6)?;
    let mut linked_path_hint: Option<String> = row.get(7)?;
    let mut linked_at_ms: Option<i64> = row.get(8)?;
    let channel_owner_exists: i64 = row.get(11)?;
    let lane = match ChatThreadLane::from_db(&lane_str) {
        Ok(lane) => lane,
        Err(error) => return Ok(Err(error)),
    };
    let created_at_ms: i64 = row.get(3)?;
    let updated_at_ms: i64 = row.get(4)?;
    let has_linked_owner = linked_object_id
        .as_deref()
        .is_some_and(|value| !value.is_empty());
    let has_channel_owner = channel_id.as_deref().is_some_and(|value| !value.is_empty());
    if has_linked_owner == has_channel_owner
        || has_channel_owner && channel_owner_exists != 1
        || has_linked_owner && linked_at_ms.is_none()
        || !persisted_safe_integer(created_at_ms)
        || !persisted_safe_integer(updated_at_ms)
        || has_linked_owner && linked_at_ms.is_some_and(|value| !persisted_safe_integer(value))
    {
        return Ok(Err(DomainError::chat(
            "state-corrupt",
            "Chat thread ownership is corrupt.",
        )));
    }
    if !has_linked_owner {
        linked_object_id = None;
        linked_path_hint = None;
        linked_at_ms = None;
    }
    if !has_channel_owner {
        channel_id = None;
    }
    Ok(Ok(ChatThread {
        workspace_id: row.get(0)?,
        thread_id: row.get(1)?,
        title: chat_thread_display_title(&stored_title, first_body.as_deref()),
        created_at_ms,
        updated_at_ms,
        lane,
        channel_id,
        linked_object_id,
        linked_path_hint,
        linked_at_ms,
    }))
}

fn map_file_thread_row(
    row: &rusqlite::Row<'_>,
) -> rusqlite::Result<Result<FileChatThread, DomainError>> {
    let stored_title: String = row.get(2)?;
    let first_body: Option<String> = row.get(10)?;
    Ok(map_thread_row(row)?.map(|mut thread| {
        let opening = first_body.as_deref().and_then(opening_comment_quote);
        if let Some((_, words)) = opening.as_ref().filter(|(_, words)| !words.is_empty()) {
            thread.title = chat_thread_display_title(&stored_title, Some(words));
        }
        FileChatThread {
            thread,
            quote: opening.map(|(quote, _)| quote),
        }
    }))
}

fn map_message_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Result<ChatMessage, DomainError>> {
    let workspace_id: String = row.get(0)?;
    let thread_id: String = row.get(1)?;
    let message_order: i64 = row.get(2)?;
    let message_id: String = row.get(3)?;
    let author_kind_str: String = row.get(4)?;
    let author_display_name: String = row.get(5)?;
    let author_user_id: Option<String> = row.get(6)?;
    let parent_message_id: Option<String> = row.get(7)?;
    let origin: Option<String> = row.get(8)?;
    let body: String = row.get(9)?;
    let created_at_ms: i64 = row.get(10)?;
    let author_owner_display_name: Option<String> = row.get(11)?;
    let automation_id: Option<String> = row.get(12)?;
    let chain_depth: Option<u32> = row.get(13)?;
    let author_actor_key: Option<String> = row.get(14)?;
    let link_grant_id: Option<String> = row.get(15)?;
    let link_principal_id: Option<String> = row.get(16)?;
    let author_agent_id: Option<String> = row.get(17)?;
    let author_reported = match parse_reported_agent(row.get(18)?) {
        Ok(reported) => reported,
        Err(error) => return Ok(Err(error)),
    };
    let agent_connection_id: Option<String> = row.get(19)?;
    let work = match parse_work_report(row.get(20)?) {
        Ok(work) => work,
        Err(error) => return Ok(Err(error)),
    };
    let deleted_at_ms: Option<i64> = row.get(21)?;
    let automation = match (automation_id, chain_depth) {
        (Some(automation_id), Some(chain_depth)) => Some(ChatMessageAutomation {
            automation_id,
            chain_depth,
        }),
        _ => None,
    };
    // The table pairs both ids with the link kind, and an agent connection only with them.
    // A deleted link message a copy first saw as a tombstone has empty ids:
    // the tombstone names no link.
    let link_author = match (link_grant_id, link_principal_id) {
        (Some(grant_id), Some(principal_id)) => Some(ChatMessageLinkAuthor {
            grant_id,
            principal_id,
            agent_connection_id,
        }),
        _ => None,
    };
    Ok(
        ChatActorKind::from_db(&author_kind_str).map(|author_kind| ChatMessage {
            author_actor_key,
            workspace_id,
            thread_id,
            message_id,
            message_order,
            author_kind,
            author_display_name,
            author_owner_display_name,
            author_user_id,
            parent_message_id,
            origin,
            body,
            created_at_ms,
            automation,
            link_author,
            author_agent_id,
            author_reported,
            work,
            attachments: Vec::new(),
            deleted_at_ms,
        }),
    )
}

fn map_reaction_row(
    row: &rusqlite::Row<'_>,
) -> rusqlite::Result<Result<ChatReaction, DomainError>> {
    let reaction_id: String = row.get(0)?;
    let thread_id: String = row.get(1)?;
    let message_id: String = row.get(2)?;
    let emoji: String = row.get(3)?;
    let author_id: String = row.get(4)?;
    let author_kind: String = row.get(5)?;
    let author_display_name: String = row.get(6)?;
    let state: String = row.get(7)?;
    let at_ms: i64 = row.get(8)?;
    let author_agent_id: String = row.get(9)?;
    Ok((|| {
        let author_kind = ChatActorKind::from_db(&author_kind)?;
        let state = ChatReactionState::from_db(&state)?;
        if !persisted_safe_integer(at_ms) {
            return Err(DomainError::StateCorrupt {
                reason: "chat reaction row is corrupt",
            });
        }
        Ok(ChatReaction {
            reaction_id,
            thread_id,
            message_id,
            emoji,
            author_id,
            author_kind,
            author_agent_id: (!author_agent_id.is_empty()).then_some(author_agent_id),
            author_display_name,
            state,
            at_ms,
        })
    })())
}

fn map_decision_row(
    row: &rusqlite::Row<'_>,
) -> rusqlite::Result<Result<ChatDecision, DomainError>> {
    let thread_id: String = row.get(0)?;
    let message_id: String = row.get(1)?;
    let state: String = row.get(2)?;
    let resolved_by_message_id: Option<String> = row.get(3)?;
    let at_ms: i64 = row.get(4)?;
    let options_json: Option<String> = row.get(5)?;
    let chosen_option: Option<String> = row.get(6)?;
    let option_details_json: Option<String> = row.get(7)?;
    Ok((|| {
        let state = ChatDecisionState::from_db(&state)?;
        if !persisted_safe_integer(at_ms) {
            return Err(DomainError::StateCorrupt {
                reason: "chat decision row is corrupt",
            });
        }
        let options = decode_poll_options(options_json.as_deref())?;
        let option_details = decode_poll_option_details(option_details_json.as_deref())?;
        Ok(ChatDecision {
            thread_id,
            message_id,
            state,
            resolved_by_message_id,
            at_ms,
            options,
            option_details,
            chosen_option,
        })
    })())
}

fn map_attachment_row(
    row: &rusqlite::Row<'_>,
) -> rusqlite::Result<Result<ChatAttachment, DomainError>> {
    let attachment_id: String = row.get(0)?;
    let thread_id: String = row.get(1)?;
    let message_id: String = row.get(2)?;
    let target_kind: String = row.get(3)?;
    let object_id: Option<String> = row.get(4)?;
    let path_hint: Option<String> = row.get(5)?;
    let heading_text: Option<String> = row.get(6)?;
    let heading_anchor: Option<String> = row.get(7)?;
    let heading_occurrence: Option<i64> = row.get(8)?;
    let created_at_ms: i64 = row.get(9)?;
    let any_heading =
        heading_text.is_some() || heading_anchor.is_some() || heading_occurrence.is_some();
    let all_heading =
        heading_text.is_some() && heading_anchor.is_some() && heading_occurrence.is_some();
    if target_kind != "file"
        || (any_heading && !all_heading)
        || heading_occurrence.is_some_and(|value| !persisted_nonnegative_safe(value))
        || !persisted_safe_integer(created_at_ms)
    {
        return Ok(Err(DomainError::chat(
            "state-corrupt",
            "Chat attachment row is corrupt.",
        )));
    }
    Ok(Ok(ChatAttachment {
        attachment_id,
        thread_id,
        message_id,
        object_id,
        path_hint,
        heading_text,
        heading_anchor,
        heading_occurrence,
        created_at_ms,
    }))
}

fn map_follow_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Result<ChatFollow, DomainError>> {
    let owner_user_id: String = row.get(0)?;
    let target_kind_str: String = row.get(1)?;
    let target_id: String = row.get(2)?;
    let state_str: String = row.get(3)?;
    let updated_at_ms: i64 = row.get(4)?;
    let origin_id: String = row.get(5)?;
    let origin_seq: i64 = row.get(6)?;
    Ok((|| {
        Ok(ChatFollow {
            owner_user_id,
            target_kind: FollowTargetKind::from_db(&target_kind_str)?,
            target_id,
            state: FollowState::from_db(&state_str)?,
            updated_at_ms,
            origin_id,
            origin_seq,
        })
    })())
}

fn map_bookmark_row(
    row: &rusqlite::Row<'_>,
) -> rusqlite::Result<Result<ChatBookmark, DomainError>> {
    let target_kind: String = row.get(2)?;
    let message_id: Option<String> = row.get(5)?;
    let mode: String = row.get(6)?;
    let state: String = row.get(8)?;
    let created_at_ms: i64 = row.get(9)?;
    let updated_at_ms: i64 = row.get(10)?;
    let generation: i64 = row.get(11)?;
    let projected_generation: i64 = row.get(12)?;
    let projection_state: String = row.get(13)?;
    let last_projected_at_ms: Option<i64> = row.get(14)?;
    if !matches!(target_kind.as_str(), "message" | "thread")
        || !matches!(mode.as_str(), "live" | "snapshot")
        || !matches!(state.as_str(), "active" | "archived")
        || !matches!(
            projection_state.as_str(),
            "pending" | "ready" | "failed" | "stale"
        )
        || (target_kind == "message") != message_id.is_some()
        || !(1..=9_007_199_254_740_991).contains(&generation)
        || !(0..=generation).contains(&projected_generation)
        || !persisted_nonnegative_safe(created_at_ms)
        || !persisted_nonnegative_safe(updated_at_ms)
        || last_projected_at_ms.is_some_and(|value| !persisted_nonnegative_safe(value))
    {
        return Ok(Err(DomainError::chat(
            "state-corrupt",
            "Chat bookmark is corrupt.",
        )));
    }
    Ok(Ok(ChatBookmark {
        bookmark_id: row.get(0)?,
        owner_user_id: row.get(1)?,
        target_kind,
        target_id: row.get(3)?,
        thread_id: row.get(4)?,
        message_id,
        mode,
        destination_path: row.get(7)?,
        state,
        created_at_ms,
        updated_at_ms,
        generation,
        projected_generation,
        projection_state,
        last_projected_at_ms,
        projection_object_id: row.get(15)?,
        failure_reason: row.get(16)?,
    }))
}

#[cfg(test)]
mod replicated_origin_tests {
    use super::{ChatMessageLinkAuthor, ReplicatedMessageAuthor, validate_replicated_link_author};

    #[test]
    fn a_replicated_link_post_needs_its_own_principal_origin() {
        let author = |origin: &str| {
            validate_replicated_link_author(
                origin,
                "link-message:m",
                "link",
                Some("grant-1"),
                Some("p"),
                None,
                None,
                None,
                false,
                false,
                "Hi",
            )
        };
        let link = ChatMessageLinkAuthor {
            grant_id: "grant-1".to_owned(),
            principal_id: "p".to_owned(),
            agent_connection_id: None,
        };
        for applies in ["relay:share-link:p", "shared:s:relay:share-link:p"] {
            assert_eq!(
                author(applies).expect(applies),
                ReplicatedMessageAuthor::Link(link.clone())
            );
        }
        for refused in [
            "shared:s:relay:share-link:q",
            "relay:share-link:q",
            "shared:s2:shared:s1:relay:share-link:p",
            "shared:s:relay:share-member:x",
            "origin_1",
        ] {
            assert!(author(refused).is_err(), "{refused}");
        }
    }

    const PERSONAL: &str = "p-aaaaaaaaaaaaaaaaaaaaaaaaaa";
    const OTHER_PERSONAL: &str = "p-bbbbbbbbbbbbbbbbbbbbbbbbbb";

    #[allow(clippy::too_many_arguments)]
    fn author(
        origin: &str,
        kind: &str,
        message_id: &str,
        link: bool,
        user: Option<&str>,
        agent: Option<&str>,
        connection: Option<&str>,
        other_account_fields: bool,
    ) -> Result<ReplicatedMessageAuthor, crate::DomainError> {
        named_author(
            origin,
            kind,
            message_id,
            link,
            user,
            agent,
            connection,
            false,
            other_account_fields,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn named_author(
        origin: &str,
        kind: &str,
        message_id: &str,
        link: bool,
        user: Option<&str>,
        agent: Option<&str>,
        connection: Option<&str>,
        owner_name: bool,
        other_account_fields: bool,
    ) -> Result<ReplicatedMessageAuthor, crate::DomainError> {
        validate_replicated_link_author(
            origin,
            message_id,
            kind,
            link.then_some("grant-1"),
            link.then_some("p"),
            connection,
            user,
            agent,
            owner_name,
            other_account_fields,
            "Hi",
        )
    }

    #[test]
    fn only_the_relay_names_a_person_on_an_agent_post_it_vouches_for() {
        let origin = format!("relay:personal-agent:{PERSONAL}");
        let personal = named_author(
            &origin,
            "agent",
            "personal-message:m",
            false,
            Some("owner"),
            Some(PERSONAL),
            Some("connection-1"),
            true,
            false,
        );
        assert_eq!(
            personal.expect("a personal agent post naming its person"),
            ReplicatedMessageAuthor::PersonalAgent {
                agent_id: PERSONAL.to_owned(),
                connection_id: "connection-1".to_owned(),
            }
        );
        // A client can't write a personal agent's post with the name, nor a link post.
        for origin in ["origin_1", "shared:s:origin_1"] {
            assert!(
                named_author(
                    origin,
                    "agent",
                    "personal-message:m",
                    false,
                    Some("owner"),
                    Some(PERSONAL),
                    Some("connection-1"),
                    true,
                    false,
                )
                .is_err(),
                "{origin}"
            );
        }
        assert!(
            named_author(
                "relay:share-link:p",
                "link",
                "link-message:m",
                true,
                None,
                None,
                None,
                true,
                false,
            )
            .is_err()
        );
    }

    #[test]
    fn a_personal_agent_origin_speaks_only_as_that_agent_for_an_account() {
        let origin = format!("relay:personal-agent:{PERSONAL}");
        let id = "personal-message:m";
        let owner = Some("owner");
        let connection = Some("connection-1");
        for (kind, message_id, link, user, agent, connection, other) in [
            ("human", id, false, owner, None, connection, false),
            (
                "agent",
                id,
                false,
                owner,
                Some(OTHER_PERSONAL),
                connection,
                false,
            ),
            ("agent", id, false, owner, None, connection, false),
            ("agent", id, false, None, Some(PERSONAL), connection, false),
            ("agent", id, false, owner, Some(PERSONAL), None, false),
            ("agent", id, false, owner, Some(PERSONAL), Some(""), false),
            ("agent", id, false, owner, Some(PERSONAL), connection, true),
            (
                "agent",
                "m",
                false,
                owner,
                Some(PERSONAL),
                connection,
                false,
            ),
            ("agent", id, true, owner, Some(PERSONAL), connection, false),
            (
                "link",
                "link-message:m",
                true,
                None,
                None,
                connection,
                false,
            ),
        ] {
            assert!(
                author(
                    &origin, kind, message_id, link, user, agent, connection, other
                )
                .is_err(),
                "{kind} {message_id} {user:?} {agent:?} {connection:?} {other}"
            );
        }
    }
}
