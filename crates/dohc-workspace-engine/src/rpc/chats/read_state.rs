use crate::EngineService;
use crate::rpc::chats::ChatKeysetCursor;
use crate::rpc::chats::bounded_chat_page_len;
use crate::rpc::chats::chat_cursor_binding;
use crate::rpc::chats::chat_page_limit;
use crate::rpc::chats::decode_chat_cursor;
use crate::rpc::chats::encode_chat_cursor;
use crate::rpc::chats::threads::ChatThreadParams;
use crate::rpc::chats::threads::thread_b2_json;
use crate::rpc::request::OperationCancellation;
use crate::rpc::request::deserialize_optional_non_null;
use crate::rpc::request::now_ms;
use crate::rpc::request::parse;
use dohc_engine_domain::AgentReader;
use dohc_engine_domain::ChatAgentReadState;
use dohc_engine_domain::ChatThreadReadState;
use dohc_engine_domain::MarkAccountThreadRead;
use dohc_engine_domain::MarkThreadRead;
use dohc_engine_protocol::error::ErrorCode;
use dohc_engine_protocol::error::WireError;
use dohc_engine_protocol::transport::RequestContext;
use dohc_engine_protocol::wire::WorkspaceHandle;
use serde::Deserialize;
use serde_json::Value;
use serde_json::json;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UnreadFileThreadPageParams {
    page_limit: Option<i64>,
    #[serde(default, deserialize_with = "deserialize_optional_non_null")]
    after_thread_id: Option<String>,
}

// Which agent reads. A run dohc dispatched names itself, and the engine reads
// its agent from the run's record. Each kind is a struct, so an unknown field
// is refused for every kind.
#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
enum ChatAgentReaderParams {
    Run {
        #[serde(rename = "runId")]
        run_id: String,
    },
    Unnamed {
        requesters: Vec<String>,
        #[serde(rename = "unattributedCounts")]
        unattributed_counts: bool,
    },
    Connected {
        #[serde(rename = "agentId")]
        agent_id: String,
        handle: String,
        requesters: Vec<String>,
        #[serde(rename = "unattributedCounts")]
        unattributed_counts: bool,
    },
}

impl From<ChatAgentReaderParams> for AgentReader {
    fn from(params: ChatAgentReaderParams) -> Self {
        match params {
            ChatAgentReaderParams::Run { run_id } => AgentReader::Run { run_id },
            ChatAgentReaderParams::Unnamed {
                requesters,
                unattributed_counts,
            } => AgentReader::Unnamed {
                requesters,
                unattributed_counts,
            },
            ChatAgentReaderParams::Connected {
                agent_id,
                handle,
                requesters,
                unattributed_counts,
            } => AgentReader::Connected {
                agent_id,
                handle,
                requesters,
                unattributed_counts,
            },
        }
    }
}

/// A cursor from one reader is refused for any other.
fn agent_reader_binding(method: &str, workspace_id: &str, reader: &AgentReader) -> String {
    let parts: Vec<&str> = match reader {
        AgentReader::Run { run_id } => vec!["run", run_id.as_str()],
        AgentReader::Unnamed {
            requesters,
            unattributed_counts,
        } => {
            let counts = if *unattributed_counts { "1" } else { "0" };
            let mut parts = vec!["unnamed", counts];
            parts.extend(requesters.iter().map(String::as_str));
            parts
        }
        AgentReader::Connected {
            agent_id,
            handle,
            requesters,
            unattributed_counts,
        } => {
            let counts = if *unattributed_counts { "1" } else { "0" };
            let mut parts = vec!["connected", agent_id.as_str(), handle.as_str(), counts];
            parts.extend(requesters.iter().map(String::as_str));
            parts
        }
    };
    chat_cursor_binding(method, workspace_id, &parts)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ChatAgentUnreadThreadPageParams {
    reader: ChatAgentReaderParams,
    page_limit: Option<i64>,
    #[serde(default, deserialize_with = "deserialize_optional_non_null")]
    cursor: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ChatAgentRequestPageParams {
    reader: ChatAgentReaderParams,
    page_limit: Option<i64>,
    #[serde(default, deserialize_with = "deserialize_optional_non_null")]
    cursor: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ChatAgentRequestsAfterParams {
    reader: ChatAgentReaderParams,
    #[serde(default, deserialize_with = "deserialize_optional_non_null")]
    channel_id: Option<String>,
    #[serde(default, deserialize_with = "deserialize_optional_non_null")]
    thread_id: Option<String>,
    #[serde(default, deserialize_with = "deserialize_optional_non_null")]
    after: Option<ChatAgentReadCoordinateParams>,
    page_limit: Option<i64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ChatAgentReadCoordinateParams {
    created_at_ms: i64,
    message_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ChatAgentReadMarkParams {
    reader: ChatAgentReaderParams,
    thread_id: String,
    up_to: ChatAgentReadCoordinateParams,
    #[serde(default, deserialize_with = "deserialize_optional_non_null")]
    last_arrived_message_id: Option<String>,
    expected_revision: Option<i64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct ChatOwnerParams {
    pub(super) owner_user_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ChatReadStateMarkParams {
    thread_id: String,
    up_to_sequence: i64,
    expected_revision: Option<i64>,
    // The workspace owner when the caller holds the owner's replication
    // context. Only then does an account mark journal.
    #[serde(default, deserialize_with = "deserialize_optional_non_null")]
    replication_owner_user_id: Option<String>,
    now_ms: Option<i64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ChatReadStateMarkAccountParams {
    thread_id: String,
    message_id: String,
    // The workspace owner when the caller holds the owner's replication
    // context. Only then does the mark journal.
    #[serde(default, deserialize_with = "deserialize_optional_non_null")]
    replication_owner_user_id: Option<String>,
    now_ms: Option<i64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ChatReadStateSeedAccountParams {
    account_user_id: String,
    seed_local: bool,
    now_ms: Option<i64>,
}

fn read_state_json(state: &ChatThreadReadState) -> Value {
    json!({
        "workspaceId": state.workspace_id,
        "threadId": state.thread_id,
        "lastReadSequence": state.last_read_sequence,
        "revision": state.revision,
        "updatedAtMs": state.updated_at_ms,
    })
}

fn agent_read_state_json(state: &ChatAgentReadState) -> Value {
    json!({
        "workspaceId": state.workspace_id,
        "threadId": state.thread_id,
        "lastReadCreatedAtMs": state.last_read_created_at_ms,
        "lastReadMessageId": state.last_read_message_id,
        "revision": state.revision,
        "updatedAtMs": state.updated_at_ms,
    })
}

impl EngineService {
    pub(crate) async fn chats_read_state_mark_thread_read(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: ChatReadStateMarkParams = parse(params)?;
        let open = self.open(handle.as_ref())?;
        let cancellation = OperationCancellation::new(ctx);
        let state = Self::read_under_ctx(
            &cancellation,
            "chats.readState.markThreadRead",
            open.actor.chat_read_state_mark_thread_read(
                MarkThreadRead {
                    workspace_id: open.workspace_id.clone(),
                    thread_id: params.thread_id,
                    up_to_sequence: params.up_to_sequence,
                    expected_revision: params.expected_revision,
                    replication_owner_user_id: params.replication_owner_user_id,
                    now_ms: params.now_ms.unwrap_or(now_ms()?),
                },
                cancellation.token(),
            ),
        )
        .await?;
        Ok(read_state_json(&state))
    }

    /// Move the account's mark in a thread forward to one of its messages, at
    /// the message's own coordinate. The local count stays.
    pub(crate) async fn chats_read_state_mark_account_read(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: ChatReadStateMarkAccountParams = parse(params)?;
        let open = self.open(handle.as_ref())?;
        let cancellation = OperationCancellation::new(ctx);
        let state = Self::read_under_ctx(
            &cancellation,
            "chats.readState.markAccountRead",
            open.actor.chat_read_state_mark_account_thread_read(
                MarkAccountThreadRead {
                    workspace_id: open.workspace_id.clone(),
                    thread_id: params.thread_id,
                    message_id: params.message_id,
                    replication_owner_user_id: params.replication_owner_user_id,
                    now_ms: params.now_ms.unwrap_or(now_ms()?),
                },
                cancellation.token(),
            ),
        )
        .await?;
        Ok(read_state_json(&state))
    }

    /// Record the account whose read places this copy shows, once, seeding
    /// its marks from this copy's local counts when `seedLocal` is set.
    pub(crate) async fn chats_read_state_seed_account(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: ChatReadStateSeedAccountParams = parse(params)?;
        let open = self.open(handle.as_ref())?;
        let cancellation = OperationCancellation::new(ctx);
        let recorded = Self::read_under_ctx(
            &cancellation,
            "chats.readState.seedAccount",
            open.actor.chat_read_state_seed_account(
                open.workspace_id.clone(),
                params.account_user_id,
                params.seed_local,
                params.now_ms.unwrap_or(now_ms()?),
                cancellation.token(),
            ),
        )
        .await?;
        Ok(json!({ "recorded": recorded }))
    }

    pub(crate) async fn chats_read_state_get(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: ChatThreadParams = parse(params)?;
        let open = self.open(handle.as_ref())?;
        let cancellation = OperationCancellation::new(ctx);
        let state = Self::read_under_ctx(
            &cancellation,
            "chats.readState.get",
            open.actor
                .chat_read_state_get(open.workspace_id.clone(), params.thread_id),
        )
        .await?;
        Ok(read_state_json(&state))
    }

    pub(crate) async fn chats_read_state_list_unread_file_threads(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: UnreadFileThreadPageParams = parse(params)?;
        let open = self.open(handle.as_ref())?;
        let page_limit = chat_page_limit(params.page_limit)?;
        let cancellation = OperationCancellation::new(ctx);
        let rows = Self::read_under_ctx(
            &cancellation,
            "chats.readState.listUnreadFileThreads",
            open.actor.chat_read_state_list_unread_file_threads(
                open.workspace_id.clone(),
                params.after_thread_id,
                page_limit,
            ),
        )
        .await?;
        Ok(Value::Array(
            rows.into_iter()
                .map(|row| {
                    json!({
                        "threadId": row.thread_id,
                        "messageCount": row.message_count,
                        "lastReadSequence": row.last_read_sequence,
                    })
                })
                .collect(),
        ))
    }

    pub(crate) async fn chats_agent_read_state_list_unread_threads(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: ChatAgentUnreadThreadPageParams = parse(params)?;
        let open = self.open(handle.as_ref())?;
        let workspace_id = open.workspace_id.clone();
        let page_limit = chat_page_limit(params.page_limit)?;
        let reader = AgentReader::from(params.reader);
        let binding = agent_reader_binding(
            "chats.agentReadState.listUnreadThreads",
            &workspace_id,
            &reader,
        );
        let cursor = decode_chat_cursor(params.cursor.as_deref(), &binding)?;
        let after = cursor
            .as_ref()
            .map(|cursor| (cursor.first, cursor.second.clone()));
        let cancellation = OperationCancellation::new(ctx);
        let rows = Self::read_under_ctx(
            &cancellation,
            "chats.agentReadState.listUnreadThreads",
            open.actor
                .chat_agent_unread_threads(workspace_id, reader, after, page_limit + 1),
        )
        .await?;
        let values: Vec<Value> = rows
            .iter()
            .take(page_limit as usize)
            .map(|row| {
                let mut thread = thread_b2_json(&row.thread);
                thread["lastRead"] = json!({
                    "createdAtMs": row.last_read_created_at_ms,
                    "messageId": row.last_read_message_id,
                });
                thread
            })
            .collect();
        let included = bounded_chat_page_len(&values)?;
        let next_cursor = if rows.len() > included {
            let last = rows
                .get(included.saturating_sub(1))
                .ok_or_else(|| WireError::new(ErrorCode::Internal, "state-corrupt"))?;
            Some(encode_chat_cursor(&ChatKeysetCursor {
                version: 1,
                binding,
                consumed: None,
                first: last.latest_created_at_ms,
                second: last.latest_message_id.clone(),
                third: None,
            })?)
        } else {
            None
        };
        Ok(json!({
            "threads": values[..included].to_vec(),
            "nextCursor": next_cursor,
        }))
    }

    pub(crate) async fn chats_agent_read_state_list_unread_requests(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: ChatAgentRequestPageParams = parse(params)?;
        let open = self.open(handle.as_ref())?;
        let workspace_id = open.workspace_id.clone();
        let page_limit = chat_page_limit(params.page_limit)?;
        let reader = AgentReader::from(params.reader);
        let binding = agent_reader_binding(
            "chats.agentReadState.listUnreadRequests",
            &workspace_id,
            &reader,
        );
        let cursor = decode_chat_cursor(params.cursor.as_deref(), &binding)?;
        let after = cursor
            .as_ref()
            .map(|cursor| (cursor.first, cursor.second.clone()));
        let cancellation = OperationCancellation::new(ctx);
        let rows = Self::read_under_ctx(
            &cancellation,
            "chats.agentReadState.listUnreadRequests",
            open.actor
                .chat_agent_unread_requests(workspace_id, reader, after, page_limit + 1),
        )
        .await?;
        let values: Vec<Value> = rows
            .iter()
            .take(page_limit as usize)
            .map(|row| {
                json!({
                    "threadId": row.thread_id,
                    "messageId": row.message_id,
                    "authorKind": row.author_kind.as_str(),
                    "createdAtMs": row.created_at_ms,
                })
            })
            .collect();
        let included = bounded_chat_page_len(&values)?;
        let next_cursor = if rows.len() > included {
            let last = rows
                .get(included.saturating_sub(1))
                .ok_or_else(|| WireError::new(ErrorCode::Internal, "state-corrupt"))?;
            Some(encode_chat_cursor(&ChatKeysetCursor {
                version: 1,
                binding,
                consumed: None,
                first: last.created_at_ms,
                second: last.message_id.clone(),
                third: None,
            })?)
        } else {
            None
        };
        Ok(json!({
            "requests": values[..included].to_vec(),
            "nextCursor": next_cursor,
        }))
    }

    /// One reader's unread requests after a coordinate, with what a waiting
    /// agent shows. The caller keeps its own place, so a request that syncs
    /// in with an older time is found on the next walk from the start.
    pub(crate) async fn chats_agent_read_state_list_requests_page(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: ChatAgentRequestsAfterParams = parse(params)?;
        let open = self.open(handle.as_ref())?;
        let page_limit = chat_page_limit(params.page_limit)?;
        let after = params
            .after
            .map(|after| (after.created_at_ms, after.message_id));
        let cancellation = OperationCancellation::new(ctx);
        let rows = Self::read_under_ctx(
            &cancellation,
            "chats.agentReadState.listRequestsPage",
            open.actor.chat_agent_requests_page(
                open.workspace_id.clone(),
                AgentReader::from(params.reader),
                params.channel_id,
                params.thread_id,
                after,
                page_limit + 1,
            ),
        )
        .await?;
        let values: Vec<Value> = rows
            .iter()
            .take(page_limit as usize)
            .map(|row| {
                let channel = row.channel.as_ref().map(|channel| {
                    json!({
                        "id": channel.channel_id,
                        "kind": channel.kind.as_str(),
                        "name": channel.name,
                        "slug": channel.slug,
                        "purpose": channel.purpose,
                    })
                });
                json!({
                    "threadId": row.request.thread_id,
                    "messageId": row.request.message_id,
                    "channel": channel,
                    "author": {
                        "kind": row.request.author_kind.as_str(),
                        "displayName": row.author_display_name,
                    },
                    "body": row.body,
                    "createdAtMs": row.request.created_at_ms,
                })
            })
            .collect();
        let included = bounded_chat_page_len(&values)?;
        Ok(json!({
            "requests": values[..included].to_vec(),
            "more": rows.len() > included,
        }))
    }

    pub(crate) async fn chats_agent_read_state_mark_thread_read(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: ChatAgentReadMarkParams = parse(params)?;
        let open = self.open(handle.as_ref())?;
        let cancellation = OperationCancellation::new(ctx);
        let state = Self::read_under_ctx(
            &cancellation,
            "chats.agentReadState.markThreadRead",
            open.actor.chat_agent_mark_thread_read(
                open.workspace_id.clone(),
                AgentReader::from(params.reader),
                params.thread_id,
                params.up_to.created_at_ms,
                params.up_to.message_id,
                params.last_arrived_message_id,
                params.expected_revision,
                now_ms()?,
                cancellation.token(),
            ),
        )
        .await?;
        Ok(agent_read_state_json(&state))
    }
}
