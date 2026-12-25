use super::ActorHandle;
use crate::error::RuntimeError;
use dohc_engine_domain::{
    AgentReader, AgentRunRecord, AgentUnreadThreadRow, ChannelGroup, ChannelThreadSummary,
    ChatAgentReadState, ChatAgentRequest, ChatAgentRequestDetail, ChatAttachment, ChatBookmark,
    ChatBookmarkTransition, ChatChannel, ChatChannelKind, ChatChannelSummary, ChatDecision,
    ChatFeedPage, ChatFeedReadState, ChatFollow, ChatMention, ChatMessage, ChatMessagePage,
    ChatProjectionFileAccess, ChatReaction, ChatStagePublication, ChatThread, ChatThreadLane,
    ChatThreadProjection, ChatThreadReadState, CreateFileThread, DispatchClaim, DispatchRecovery,
    FileChatThread, FollowTargetKind, LinkedChatStore, MarkAccountThreadRead, MarkThreadRead,
    MentionCursor, OpenQuestions, PendingBookmarkRow, ResolveDecision, RunRecordLink, SaveBookmark,
    SendMessage, SetFollow, SetReaction, StartChannelThread, StreamPage, StreamPosition,
    ThreadDispatchPause, ThreadWithChannel, UnreadFileThread,
};
use dohc_engine_storage::NoFaults;
use tokio_util::sync::CancellationToken;

impl ActorHandle {
    /// Run one chat call on the actor, then announce the Group automation
    /// claims its committed writes took, including those of parked messages
    /// a write released.
    async fn run_chats<R: Send + 'static>(
        &self,
        work: impl FnOnce(&mut LinkedChatStore<'_>) -> Result<R, RuntimeError> + Send + 'static,
    ) -> Result<R, RuntimeError> {
        let claims = self.claims.clone();
        self.run(move |store, _| {
            let mut chats = LinkedChatStore::new(store);
            let result = work(&mut chats);
            claims.announce(&chats.take_automation_claims());
            result
        })
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn chat_channel_create(
        &self,
        workspace_id: String,
        channel_id: String,
        name: String,
        kind: ChatChannelKind,
        group: ChannelGroup,
        now_ms: i64,
        token: CancellationToken,
    ) -> Result<ChatChannel, RuntimeError> {
        self.run_chats(move |chats| {
            if token.is_cancelled() {
                Err(RuntimeError::Cancelled)
            } else {
                chats
                    .create_group(
                        &workspace_id,
                        &channel_id,
                        &name,
                        kind,
                        group,
                        now_ms,
                        &NoFaults,
                    )
                    .map_err(RuntimeError::from)
            }
        })
        .await
    }

    pub async fn chat_channel_ensure_general(
        &self,
        workspace_id: String,
        now_ms: i64,
        token: CancellationToken,
    ) -> Result<ChatChannel, RuntimeError> {
        self.run_chats(move |chats| {
            if token.is_cancelled() {
                Err(RuntimeError::Cancelled)
            } else {
                chats
                    .ensure_general_channel(&workspace_id, now_ms, &NoFaults)
                    .map_err(RuntimeError::from)
            }
        })
        .await
    }

    pub async fn chat_channel_ensure_agent(
        &self,
        workspace_id: String,
        agent_id: String,
        agent_name: String,
        now_ms: i64,
        token: CancellationToken,
    ) -> Result<ChatChannel, RuntimeError> {
        self.run_chats(move |chats| {
            if token.is_cancelled() {
                Err(RuntimeError::Cancelled)
            } else {
                chats
                    .ensure_agent_channel(&workspace_id, &agent_id, &agent_name, now_ms, &NoFaults)
                    .map_err(RuntimeError::from)
            }
        })
        .await
    }

    pub async fn chat_channels_list(
        &self,
        workspace_id: String,
        after: Option<(i64, String)>,
        limit: i64,
    ) -> Result<Vec<ChatChannelSummary>, RuntimeError> {
        self.run_chats(move |chats| {
            chats
                .list_channels_page(
                    &workspace_id,
                    after.as_ref().map(|(at, id)| (*at, id.as_str())),
                    limit,
                )
                .map_err(RuntimeError::from)
        })
        .await
    }

    pub async fn chat_channel_find_by_slug(
        &self,
        workspace_id: String,
        slug: String,
    ) -> Result<Option<ChatChannel>, RuntimeError> {
        self.run_chats(move |chats| {
            chats
                .find_channel_by_slug(&workspace_id, &slug)
                .map_err(RuntimeError::from)
        })
        .await
    }

    pub async fn chat_channel_get_wire_id(
        &self,
        workspace_id: String,
        channel_id: String,
    ) -> Result<Option<String>, RuntimeError> {
        self.run_chats(move |chats| {
            chats
                .get_channel_wire_id(&workspace_id, &channel_id)
                .map_err(RuntimeError::from)
        })
        .await
    }

    /// Also returns the Group automation claims the write took, for the
    /// caller to announce after commit.
    pub async fn chat_thread_start(
        &self,
        input: StartChannelThread,
        author_actor_key: Option<String>,
        stage_receipt: bool,
        token: CancellationToken,
    ) -> Result<(ChatThread, ChatMessage), RuntimeError> {
        self.run_chats(move |chats| {
            if token.is_cancelled() {
                Err(RuntimeError::Cancelled)
            } else {
                chats
                    .record_stage_receipts(stage_receipt)
                    .start_admitted_channel_thread(&input, author_actor_key.as_deref(), &NoFaults)
                    .map_err(RuntimeError::from)
            }
        })
        .await
    }

    pub async fn chat_thread_create(
        &self,
        input: CreateFileThread,
        token: CancellationToken,
    ) -> Result<ChatThread, RuntimeError> {
        self.run_chats(move |chats| {
            if token.is_cancelled() {
                Err(RuntimeError::Cancelled)
            } else {
                chats
                    .create_thread(&input, &NoFaults)
                    .map_err(RuntimeError::from)
            }
        })
        .await
    }

    pub async fn chat_threads_list(
        &self,
        workspace_id: String,
        after: Option<(i64, String)>,
        limit: i64,
    ) -> Result<Vec<ChatThread>, RuntimeError> {
        self.run_chats(move |chats| {
            chats
                .list_threads(&workspace_id, after, limit)
                .map_err(RuntimeError::from)
        })
        .await
    }

    pub async fn chat_threads_list_for_file(
        &self,
        workspace_id: String,
        object_id: String,
        after: Option<(i64, String)>,
        limit: i64,
    ) -> Result<Vec<FileChatThread>, RuntimeError> {
        self.run_chats(move |chats| {
            chats
                .list_threads_for_file(&workspace_id, &object_id, after, limit)
                .map_err(RuntimeError::from)
        })
        .await
    }

    pub async fn chat_threads_list_for_channel(
        &self,
        workspace_id: String,
        channel_id: String,
        lane: ChatThreadLane,
        after: Option<(i64, String)>,
        limit: i64,
    ) -> Result<Vec<ChannelThreadSummary>, RuntimeError> {
        self.run_chats(move |chats| {
            chats
                .list_channel_threads_in_lane(&workspace_id, &channel_id, lane, after, limit)
                .map_err(RuntimeError::from)
        })
        .await
    }

    pub async fn chat_stream_list(
        &self,
        workspace_id: String,
        channel_id: String,
        before: Option<StreamPosition>,
        limit: i64,
    ) -> Result<StreamPage, RuntimeError> {
        self.run_chats(move |chats| {
            chats
                .list_group_stream(&workspace_id, &channel_id, before.as_ref(), limit)
                .map_err(RuntimeError::from)
        })
        .await
    }

    pub async fn chat_thread_get(
        &self,
        workspace_id: String,
        thread_id: String,
    ) -> Result<ThreadWithChannel, RuntimeError> {
        self.run_chats(move |chats| {
            chats
                .get_thread(&workspace_id, &thread_id)
                .map_err(RuntimeError::from)
        })
        .await
    }

    pub async fn chat_thread_find_channel_id(
        &self,
        workspace_id: String,
        thread_id: String,
    ) -> Result<Option<String>, RuntimeError> {
        self.run_chats(move |chats| {
            chats
                .find_thread_channel_id(&workspace_id, &thread_id)
                .map_err(RuntimeError::from)
        })
        .await
    }

    pub async fn chat_thread_get_projection(
        &self,
        workspace_id: String,
        thread_id: String,
        linked_file_access: ChatProjectionFileAccess,
    ) -> Result<ChatThreadProjection, RuntimeError> {
        self.run_chats(move |chats| {
            chats
                .get_thread_projection(&workspace_id, &thread_id, linked_file_access)
                .map_err(RuntimeError::from)
        })
        .await
    }

    pub async fn chat_attachments_list_for_thread(
        &self,
        workspace_id: String,
        thread_id: String,
        after: Option<(i64, String)>,
        limit: i64,
    ) -> Result<Vec<ChatAttachment>, RuntimeError> {
        self.run_chats(move |chats| {
            chats
                .list_thread_attachments(&workspace_id, &thread_id, after, limit)
                .map_err(RuntimeError::from)
        })
        .await
    }

    pub async fn chat_mentions_backfill(
        &self,
        workspace_id: String,
        token: CancellationToken,
    ) -> Result<i64, RuntimeError> {
        self.run_chats(move |chats| {
            if token.is_cancelled() {
                Err(RuntimeError::Cancelled)
            } else {
                chats
                    .backfill_mentions(&workspace_id, &NoFaults)
                    .map_err(RuntimeError::from)
            }
        })
        .await
    }

    pub async fn chat_mentions_list_for_handle(
        &self,
        workspace_id: String,
        handle: String,
        after: Option<MentionCursor>,
        limit: i64,
    ) -> Result<Vec<ChatMention>, RuntimeError> {
        self.run_chats(move |chats| {
            chats
                .list_mentions_for_handle(&workspace_id, &handle, after, limit)
                .map_err(RuntimeError::from)
        })
        .await
    }

    /// Also returns the Group automation claims the write took, for the
    /// caller to announce after commit.
    pub async fn chat_message_send(
        &self,
        input: SendMessage,
        author_actor_key: Option<String>,
        stage_receipt: bool,
        token: CancellationToken,
    ) -> Result<ChatMessage, RuntimeError> {
        self.run_chats(move |chats| {
            if token.is_cancelled() {
                Err(RuntimeError::Cancelled)
            } else {
                chats
                    .record_stage_receipts(stage_receipt)
                    .send_admitted_message(&input, author_actor_key.as_deref(), &NoFaults)
                    .map_err(RuntimeError::from)
            }
        })
        .await
    }

    pub async fn chat_message_get(
        &self,
        workspace_id: String,
        message_id: String,
    ) -> Result<ChatMessage, RuntimeError> {
        self.run_chats(move |chats| {
            chats
                .get_message(&workspace_id, &message_id)
                .map_err(RuntimeError::from)
        })
        .await
    }

    pub async fn chat_decision_resolve(
        &self,
        input: ResolveDecision,
        stage_receipt: bool,
        token: CancellationToken,
    ) -> Result<ChatDecision, RuntimeError> {
        self.run_chats(move |chats| {
            if token.is_cancelled() {
                Err(RuntimeError::Cancelled)
            } else {
                chats
                    .record_stage_receipts(stage_receipt)
                    .resolve_decision(&input, &NoFaults)
                    .map_err(RuntimeError::from)
            }
        })
        .await
    }

    /// Each stage key's receipt and its journal rows' publication, read from
    /// one snapshot.
    pub async fn chat_publication_state(
        &self,
        workspace_id: String,
        stage_keys: Vec<String>,
    ) -> Result<Vec<ChatStagePublication>, RuntimeError> {
        self.run_chats(move |chats| {
            chats
                .publication_state(&workspace_id, &stage_keys)
                .map_err(RuntimeError::from)
        })
        .await
    }

    pub async fn chat_decisions_list(
        &self,
        workspace_id: String,
        thread_id: String,
        after: Option<(i64, String)>,
        limit: i64,
    ) -> Result<Vec<ChatDecision>, RuntimeError> {
        self.run_chats(move |chats| {
            chats
                .list_thread_decisions(&workspace_id, &thread_id, after, limit)
                .map_err(RuntimeError::from)
        })
        .await
    }

    /// The open questions the owner's own agents asked in this home.
    pub async fn chat_open_questions(
        &self,
        workspace_id: String,
        owner_user_id: Option<String>,
    ) -> Result<OpenQuestions, RuntimeError> {
        self.run_chats(move |chats| {
            chats
                .open_questions(&workspace_id, owner_user_id.as_deref())
                .map_err(RuntimeError::from)
        })
        .await
    }

    pub async fn chat_reaction_set(
        &self,
        input: SetReaction,
        stage_receipt: bool,
        token: CancellationToken,
    ) -> Result<ChatReaction, RuntimeError> {
        self.run_chats(move |chats| {
            if token.is_cancelled() {
                Err(RuntimeError::Cancelled)
            } else {
                chats
                    .record_stage_receipts(stage_receipt)
                    .set_reaction(&input, &NoFaults)
                    .map_err(RuntimeError::from)
            }
        })
        .await
    }

    pub async fn chat_reactions_list(
        &self,
        workspace_id: String,
        thread_id: String,
        after: Option<(i64, String)>,
        limit: i64,
    ) -> Result<Vec<ChatReaction>, RuntimeError> {
        self.run_chats(move |chats| {
            chats
                .list_reactions(&workspace_id, &thread_id, after, limit)
                .map_err(RuntimeError::from)
        })
        .await
    }

    pub async fn chat_messages_list(
        &self,
        workspace_id: String,
        thread_id: String,
        limit: i64,
        after_message_order: Option<i64>,
    ) -> Result<ChatMessagePage, RuntimeError> {
        self.run_chats(move |chats| {
            chats
                .list_messages(&workspace_id, &thread_id, limit, after_message_order)
                .map_err(RuntimeError::from)
        })
        .await
    }

    pub async fn chat_thread_revision(
        &self,
        workspace_id: String,
        thread_id: String,
    ) -> Result<i64, RuntimeError> {
        self.run_chats(move |chats| {
            chats
                .conversation_revision(&workspace_id, &thread_id)
                .map_err(RuntimeError::from)
        })
        .await
    }

    pub async fn chat_read_state_mark_thread_read(
        &self,
        input: MarkThreadRead,
        token: CancellationToken,
    ) -> Result<ChatThreadReadState, RuntimeError> {
        self.run_chats(move |chats| {
            if token.is_cancelled() {
                Err(RuntimeError::Cancelled)
            } else {
                chats
                    .mark_thread_read(&input, &NoFaults)
                    .map_err(RuntimeError::from)
            }
        })
        .await
    }

    pub async fn chat_read_state_mark_account_thread_read(
        &self,
        input: MarkAccountThreadRead,
        token: CancellationToken,
    ) -> Result<ChatThreadReadState, RuntimeError> {
        self.run_chats(move |chats| {
            if token.is_cancelled() {
                Err(RuntimeError::Cancelled)
            } else {
                chats
                    .mark_account_thread_read(&input, &NoFaults)
                    .map_err(RuntimeError::from)
            }
        })
        .await
    }

    pub async fn chat_read_state_seed_account(
        &self,
        workspace_id: String,
        account_user_id: String,
        seed_local: bool,
        now_ms: i64,
        token: CancellationToken,
    ) -> Result<bool, RuntimeError> {
        self.run_chats(move |chats| {
            if token.is_cancelled() {
                Err(RuntimeError::Cancelled)
            } else {
                chats
                    .seed_account_reads(
                        &workspace_id,
                        &account_user_id,
                        seed_local,
                        now_ms,
                        &NoFaults,
                    )
                    .map_err(RuntimeError::from)
            }
        })
        .await
    }

    pub async fn chat_read_state_get(
        &self,
        workspace_id: String,
        thread_id: String,
    ) -> Result<ChatThreadReadState, RuntimeError> {
        self.run_chats(move |chats| {
            chats
                .read_state(&workspace_id, &thread_id)
                .map_err(RuntimeError::from)
        })
        .await
    }

    pub async fn chat_read_state_list_unread_file_threads(
        &self,
        workspace_id: String,
        after_thread_id: Option<String>,
        limit: i64,
    ) -> Result<Vec<UnreadFileThread>, RuntimeError> {
        self.run_chats(move |chats| {
            chats
                .list_unread_file_threads(&workspace_id, after_thread_id.as_deref(), limit)
                .map_err(RuntimeError::from)
        })
        .await
    }

    pub async fn chat_agent_unread_requests(
        &self,
        workspace_id: String,
        reader: AgentReader,
        after: Option<(i64, String)>,
        limit: i64,
    ) -> Result<Vec<ChatAgentRequest>, RuntimeError> {
        self.run_chats(move |chats| {
            chats
                .list_agent_unread_requests(&workspace_id, &reader, after, limit)
                .map_err(RuntimeError::from)
        })
        .await
    }

    pub async fn chat_agent_requests_page(
        &self,
        workspace_id: String,
        reader: AgentReader,
        channel_id: Option<String>,
        thread_id: Option<String>,
        after: Option<(i64, String)>,
        limit: i64,
    ) -> Result<Vec<ChatAgentRequestDetail>, RuntimeError> {
        self.run_chats(move |chats| {
            chats
                .list_agent_requests_page(
                    &workspace_id,
                    &reader,
                    channel_id.as_deref(),
                    thread_id.as_deref(),
                    after,
                    limit,
                )
                .map_err(RuntimeError::from)
        })
        .await
    }

    pub async fn chat_agent_unread_threads(
        &self,
        workspace_id: String,
        reader: AgentReader,
        after: Option<(i64, String)>,
        limit: i64,
    ) -> Result<Vec<AgentUnreadThreadRow>, RuntimeError> {
        self.run_chats(move |chats| {
            chats
                .list_agent_unread_threads(&workspace_id, &reader, after, limit)
                .map_err(RuntimeError::from)
        })
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn chat_agent_mark_thread_read(
        &self,
        workspace_id: String,
        reader: AgentReader,
        thread_id: String,
        up_to_created_at_ms: i64,
        up_to_message_id: String,
        last_arrived_message_id: Option<String>,
        expected_revision: Option<i64>,
        now_ms: i64,
        token: CancellationToken,
    ) -> Result<ChatAgentReadState, RuntimeError> {
        self.run_chats(move |chats| {
            if token.is_cancelled() {
                Err(RuntimeError::Cancelled)
            } else {
                chats
                    .mark_thread_read_by_agent(
                        &workspace_id,
                        &reader,
                        &thread_id,
                        up_to_created_at_ms,
                        &up_to_message_id,
                        last_arrived_message_id.as_deref(),
                        expected_revision,
                        now_ms,
                        &NoFaults,
                    )
                    .map_err(RuntimeError::from)
            }
        })
        .await
    }

    pub async fn chat_follow_set(
        &self,
        input: SetFollow,
        token: CancellationToken,
    ) -> Result<ChatFollow, RuntimeError> {
        self.run_chats(move |chats| {
            if token.is_cancelled() {
                Err(RuntimeError::Cancelled)
            } else {
                chats
                    .set_follow(&input, &NoFaults)
                    .map_err(RuntimeError::from)
            }
        })
        .await
    }

    pub async fn chat_follows_list(
        &self,
        workspace_id: String,
        owner_user_id: String,
        state: Option<String>,
        after: Option<(FollowTargetKind, String)>,
        limit: i64,
    ) -> Result<Vec<ChatFollow>, RuntimeError> {
        self.run_chats(move |chats| {
            chats
                .list_follows_page(
                    &workspace_id,
                    &owner_user_id,
                    state.as_deref(),
                    after.as_ref().map(|(kind, id)| (*kind, id.as_str())),
                    limit,
                )
                .map_err(RuntimeError::from)
        })
        .await
    }

    pub async fn chat_follows_ensure_defaults(
        &self,
        workspace_id: String,
        owner_user_id: String,
        token: CancellationToken,
    ) -> Result<(), RuntimeError> {
        self.run_chats(move |chats| {
            if token.is_cancelled() {
                Err(RuntimeError::Cancelled)
            } else {
                chats
                    .ensure_default_channel_follows(&workspace_id, &owner_user_id, &NoFaults)
                    .map_err(RuntimeError::from)
            }
        })
        .await
    }

    pub async fn chat_bookmark_find(
        &self,
        workspace_id: String,
        owner_user_id: String,
        bookmark_id: String,
    ) -> Result<Option<ChatBookmark>, RuntimeError> {
        self.run_chats(move |chats| {
            chats
                .find_bookmark(&workspace_id, &owner_user_id, &bookmark_id)
                .map_err(RuntimeError::from)
        })
        .await
    }

    pub async fn chat_bookmarks_list_pending(
        &self,
        workspace_id: String,
        owner_user_id: String,
        limit: i64,
        after: Option<(i64, String)>,
    ) -> Result<Vec<PendingBookmarkRow>, RuntimeError> {
        self.run_chats(move |chats| {
            chats
                .list_pending_bookmarks_page(&workspace_id, &owner_user_id, limit, after)
                .map_err(RuntimeError::from)
        })
        .await
    }

    pub async fn chat_feed_mark_seen(
        &self,
        workspace_id: String,
        owner_user_id: String,
        replication_owner_user_id: Option<String>,
        head_cursor: String,
        now_ms: i64,
        token: CancellationToken,
    ) -> Result<ChatFeedReadState, RuntimeError> {
        self.run_chats(move |chats| {
            if token.is_cancelled() {
                Err(RuntimeError::Cancelled)
            } else {
                chats
                    .mark_feed_seen(
                        &workspace_id,
                        &owner_user_id,
                        replication_owner_user_id.as_deref(),
                        &head_cursor,
                        now_ms,
                        &NoFaults,
                    )
                    .map_err(RuntimeError::from)
            }
        })
        .await
    }

    pub async fn chat_feed_list_personal(
        &self,
        workspace_id: String,
        owner_user_id: String,
        limit: Option<i64>,
        cursor: Option<String>,
    ) -> Result<ChatFeedPage, RuntimeError> {
        self.run_chats(move |chats| {
            chats
                .list_personal_feed(&workspace_id, &owner_user_id, limit, cursor.as_deref())
                .map_err(RuntimeError::from)
        })
        .await
    }

    pub async fn chat_bookmark_save(
        &self,
        input: SaveBookmark,
        token: CancellationToken,
    ) -> Result<ChatBookmark, RuntimeError> {
        self.run_chats(move |chats| {
            if token.is_cancelled() {
                Err(RuntimeError::Cancelled)
            } else {
                chats
                    .save_bookmark(&input, &NoFaults)
                    .map_err(RuntimeError::from)
            }
        })
        .await
    }

    pub async fn chat_bookmarks_list(
        &self,
        workspace_id: String,
        owner_user_id: String,
        state: Option<String>,
    ) -> Result<Vec<ChatBookmark>, RuntimeError> {
        self.run_chats(move |chats| {
            chats
                .list_bookmarks(&workspace_id, &owner_user_id, state.as_deref())
                .map_err(RuntimeError::from)
        })
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn chat_bookmark_mark_ready(
        &self,
        workspace_id: String,
        owner_user_id: String,
        bookmark_id: String,
        generation: i64,
        projected_at_ms: i64,
        projection_object_id: Option<String>,
        projection_path: Option<String>,
        token: CancellationToken,
    ) -> Result<ChatBookmarkTransition, RuntimeError> {
        self.run_chats(move |chats| {
            if token.is_cancelled() {
                Err(RuntimeError::Cancelled)
            } else {
                chats
                    .mark_bookmark_ready(
                        &workspace_id,
                        &owner_user_id,
                        &bookmark_id,
                        generation,
                        projected_at_ms,
                        projection_object_id.as_deref(),
                        projection_path.as_deref(),
                        &NoFaults,
                    )
                    .map_err(RuntimeError::from)
            }
        })
        .await
    }

    pub async fn chat_bookmark_archive(
        &self,
        workspace_id: String,
        owner_user_id: String,
        bookmark_id: String,
        now_ms: i64,
        token: CancellationToken,
    ) -> Result<ChatBookmark, RuntimeError> {
        self.run_chats(move |chats| {
            if token.is_cancelled() {
                Err(RuntimeError::Cancelled)
            } else {
                chats
                    .archive_bookmark(
                        &workspace_id,
                        &owner_user_id,
                        &bookmark_id,
                        now_ms,
                        &NoFaults,
                    )
                    .map_err(RuntimeError::from)
            }
        })
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn chat_bookmark_mark_pending(
        &self,
        workspace_id: String,
        owner_user_id: String,
        bookmark_id: String,
        request_id: String,
        now_ms: i64,
        token: CancellationToken,
    ) -> Result<ChatBookmark, RuntimeError> {
        self.run_chats(move |chats| {
            if token.is_cancelled() {
                Err(RuntimeError::Cancelled)
            } else {
                chats
                    .mark_bookmark_pending(
                        &workspace_id,
                        &owner_user_id,
                        &bookmark_id,
                        &request_id,
                        now_ms,
                        &NoFaults,
                    )
                    .map_err(RuntimeError::from)
            }
        })
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn chat_bookmark_retry_failed(
        &self,
        workspace_id: String,
        owner_user_id: String,
        bookmark_id: String,
        generation: i64,
        now_ms: i64,
        token: CancellationToken,
    ) -> Result<ChatBookmarkTransition, RuntimeError> {
        self.run_chats(move |chats| {
            if token.is_cancelled() {
                Err(RuntimeError::Cancelled)
            } else {
                chats
                    .retry_failed_bookmark(
                        &workspace_id,
                        &owner_user_id,
                        &bookmark_id,
                        generation,
                        now_ms,
                        &NoFaults,
                    )
                    .map_err(RuntimeError::from)
            }
        })
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn chat_bookmark_mark_failed(
        &self,
        workspace_id: String,
        owner_user_id: String,
        bookmark_id: String,
        generation: i64,
        failure_reason: String,
        now_ms: i64,
        token: CancellationToken,
    ) -> Result<ChatBookmarkTransition, RuntimeError> {
        self.run_chats(move |chats| {
            if token.is_cancelled() {
                Err(RuntimeError::Cancelled)
            } else {
                chats
                    .mark_bookmark_failed(
                        &workspace_id,
                        &owner_user_id,
                        &bookmark_id,
                        generation,
                        &failure_reason,
                        now_ms,
                        &NoFaults,
                    )
                    .map_err(RuntimeError::from)
            }
        })
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn chat_bookmark_mark_stale(
        &self,
        workspace_id: String,
        owner_user_id: String,
        bookmark_id: String,
        generation: i64,
        failure_reason: Option<String>,
        now_ms: i64,
        token: CancellationToken,
    ) -> Result<ChatBookmarkTransition, RuntimeError> {
        self.run_chats(move |chats| {
            if token.is_cancelled() {
                Err(RuntimeError::Cancelled)
            } else {
                chats
                    .mark_bookmark_stale(
                        &workspace_id,
                        &owner_user_id,
                        &bookmark_id,
                        generation,
                        failure_reason.as_deref(),
                        now_ms,
                        &NoFaults,
                    )
                    .map_err(RuntimeError::from)
            }
        })
        .await
    }

    pub async fn chat_dispatch_enqueue(
        &self,
        workspace_id: String,
        trigger_message_id: String,
        agent_id: String,
        thread_id: String,
        now_ms: i64,
        token: CancellationToken,
    ) -> Result<bool, RuntimeError> {
        self.run_chats(move |chats| {
            if token.is_cancelled() {
                Err(RuntimeError::Cancelled)
            } else {
                chats
                    .enqueue_dispatch(
                        &workspace_id,
                        &trigger_message_id,
                        &agent_id,
                        &thread_id,
                        now_ms,
                        &NoFaults,
                    )
                    .map_err(RuntimeError::from)
            }
        })
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn chat_dispatch_claim_next_pending(
        &self,
        workspace_id: String,
        agent_id: String,
        run_id: String,
        command: String,
        log_path: Option<String>,
        now_ms: i64,
        token: CancellationToken,
    ) -> Result<Option<DispatchClaim>, RuntimeError> {
        self.run_chats(move |chats| {
            if token.is_cancelled() {
                Err(RuntimeError::Cancelled)
            } else {
                chats
                    .claim_next_pending(
                        &workspace_id,
                        &agent_id,
                        &run_id,
                        &command,
                        log_path.as_deref(),
                        now_ms,
                        &NoFaults,
                    )
                    .map_err(RuntimeError::from)
            }
        })
        .await
    }

    pub async fn chat_dispatch_list_pending(
        &self,
        workspace_id: String,
        after: Option<(i64, String, String)>,
        limit: i64,
    ) -> Result<Vec<dohc_engine_domain::DispatchRecord>, RuntimeError> {
        self.run_chats(move |chats| {
            chats
                .list_pending_dispatches(&workspace_id, after, limit)
                .map_err(RuntimeError::from)
        })
        .await
    }

    pub async fn chat_dispatch_open_runs(
        &self,
        workspace_id: String,
        after: Option<(i64, String)>,
        limit: i64,
    ) -> Result<Vec<DispatchClaim>, RuntimeError> {
        self.run_chats(move |chats| {
            chats
                .list_open_dispatch_runs(&workspace_id, after, limit)
                .map_err(RuntimeError::from)
        })
        .await
    }

    pub async fn chat_dispatch_list_run_messages(
        &self,
        workspace_id: String,
        run_id: String,
        after_message_id: Option<String>,
        limit: i64,
    ) -> Result<Vec<String>, RuntimeError> {
        self.run_chats(move |chats| {
            chats
                .list_run_messages(&workspace_id, &run_id, after_message_id, limit)
                .map_err(RuntimeError::from)
        })
        .await
    }

    pub async fn chat_dispatch_run_id_for_message(
        &self,
        workspace_id: String,
        message_id: String,
    ) -> Result<Option<String>, RuntimeError> {
        self.run_chats(move |chats| {
            chats
                .dispatch_run_id_for_message(&workspace_id, &message_id)
                .map_err(RuntimeError::from)
        })
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn chat_dispatch_run_records_for_thread(
        &self,
        workspace_id: String,
        thread_id: String,
        run_limit: Option<i64>,
        after: Option<(i64, String, String)>,
        page_limit: i64,
    ) -> Result<Vec<RunRecordLink>, RuntimeError> {
        self.run_chats(move |chats| {
            chats
                .run_records_for_thread(&workspace_id, &thread_id, run_limit, after, page_limit)
                .map_err(RuntimeError::from)
        })
        .await
    }

    pub async fn chat_dispatch_latest_run_for_thread(
        &self,
        workspace_id: String,
        thread_id: String,
        agent_id: Option<String>,
    ) -> Result<Option<AgentRunRecord>, RuntimeError> {
        self.run_chats(move |chats| {
            chats
                .latest_run_for_thread(&workspace_id, &thread_id, agent_id.as_deref())
                .map_err(RuntimeError::from)
        })
        .await
    }

    pub async fn chat_dispatch_get_run_record(
        &self,
        workspace_id: String,
        run_id: String,
    ) -> Result<Option<AgentRunRecord>, RuntimeError> {
        self.run_chats(move |chats| {
            chats
                .get_run_record(&workspace_id, &run_id)
                .map_err(RuntimeError::from)
        })
        .await
    }

    pub async fn chat_dispatch_thread_paused(
        &self,
        workspace_id: String,
        thread_id: String,
    ) -> Result<bool, RuntimeError> {
        self.run_chats(move |chats| {
            chats
                .thread_dispatch_paused(&workspace_id, &thread_id)
                .map_err(RuntimeError::from)
        })
        .await
    }

    pub async fn chat_dispatch_get_thread_pause_state(
        &self,
        workspace_id: String,
        thread_id: String,
    ) -> Result<Option<ThreadDispatchPause>, RuntimeError> {
        self.run_chats(move |chats| {
            chats
                .get_thread_dispatch_pause_state(&workspace_id, &thread_id)
                .map_err(RuntimeError::from)
        })
        .await
    }

    pub async fn chat_dispatch_recent_count(
        &self,
        workspace_id: String,
        thread_id: String,
        since_ms: f64,
    ) -> Result<i64, RuntimeError> {
        self.run_chats(move |chats| {
            chats
                .recent_dispatch_count(&workspace_id, &thread_id, since_ms)
                .map_err(RuntimeError::from)
        })
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn chat_dispatch_fail_pending_for_thread(
        &self,
        workspace_id: String,
        thread_id: String,
        agent_id: String,
        reason: String,
        now_ms: i64,
        token: CancellationToken,
    ) -> Result<i64, RuntimeError> {
        self.run_chats(move |chats| {
            if token.is_cancelled() {
                Err(RuntimeError::Cancelled)
            } else {
                chats
                    .fail_pending_for_thread(
                        &workspace_id,
                        &thread_id,
                        &agent_id,
                        &reason,
                        now_ms,
                        &NoFaults,
                    )
                    .map_err(RuntimeError::from)
            }
        })
        .await
    }

    pub async fn chat_dispatch_cover_delivered(
        &self,
        workspace_id: String,
        run_id: String,
        message_ids: Vec<String>,
        now_ms: i64,
        token: CancellationToken,
    ) -> Result<i64, RuntimeError> {
        self.run_chats(move |chats| {
            if token.is_cancelled() {
                Err(RuntimeError::Cancelled)
            } else {
                chats
                    .cover_delivered_requests(
                        &workspace_id,
                        &run_id,
                        &message_ids,
                        now_ms,
                        &NoFaults,
                    )
                    .map_err(RuntimeError::from)
            }
        })
        .await
    }

    pub async fn chat_dispatch_record_run_message(
        &self,
        workspace_id: String,
        message_id: String,
        run_id: String,
        token: CancellationToken,
    ) -> Result<bool, RuntimeError> {
        self.run_chats(move |chats| {
            if token.is_cancelled() {
                Err(RuntimeError::Cancelled)
            } else {
                chats
                    .record_run_message(&workspace_id, &message_id, &run_id, &NoFaults)
                    .map_err(RuntimeError::from)
            }
        })
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn chat_dispatch_set_thread_paused(
        &self,
        workspace_id: String,
        thread_id: String,
        paused: bool,
        reason: Option<String>,
        now_ms: i64,
        token: CancellationToken,
    ) -> Result<ThreadDispatchPause, RuntimeError> {
        self.run_chats(move |chats| {
            if token.is_cancelled() {
                Err(RuntimeError::Cancelled)
            } else {
                chats
                    .set_thread_dispatch_paused(
                        &workspace_id,
                        &thread_id,
                        paused,
                        reason.as_deref(),
                        now_ms,
                        &NoFaults,
                    )
                    .map_err(RuntimeError::from)
            }
        })
        .await
    }

    pub async fn chat_dispatch_mark_failure_handled(
        &self,
        workspace_id: String,
        run_id: String,
        token: CancellationToken,
    ) -> Result<AgentRunRecord, RuntimeError> {
        self.run_chats(move |chats| {
            if token.is_cancelled() {
                Err(RuntimeError::Cancelled)
            } else {
                chats
                    .mark_failure_handled(&workspace_id, &run_id, &NoFaults)
                    .map_err(RuntimeError::from)
            }
        })
        .await
    }

    pub async fn chat_dispatch_requeue_failed_trigger(
        &self,
        workspace_id: String,
        trigger_message_id: String,
        run_id: String,
        now_ms: i64,
        token: CancellationToken,
    ) -> Result<bool, RuntimeError> {
        self.run_chats(move |chats| {
            if token.is_cancelled() {
                Err(RuntimeError::Cancelled)
            } else {
                chats
                    .requeue_failed_trigger(
                        &workspace_id,
                        &trigger_message_id,
                        &run_id,
                        now_ms,
                        &NoFaults,
                    )
                    .map_err(RuntimeError::from)
            }
        })
        .await
    }

    pub async fn chat_dispatch_list_failed_run_recoveries(
        &self,
        workspace_id: String,
        thread_id: Option<String>,
        after: Option<(i64, String)>,
        limit: i64,
    ) -> Result<Vec<DispatchRecovery>, RuntimeError> {
        self.run_chats(move |chats| {
            chats
                .list_failed_run_recoveries(&workspace_id, thread_id.as_deref(), after, limit)
                .map_err(RuntimeError::from)
        })
        .await
    }

    pub async fn chat_dispatch_complete(
        &self,
        workspace_id: String,
        run_id: String,
        exit_code: i64,
        now_ms: i64,
        token: CancellationToken,
    ) -> Result<(), RuntimeError> {
        self.run_chats(move |chats| {
            if token.is_cancelled() {
                Err(RuntimeError::Cancelled)
            } else {
                chats
                    .complete_dispatch(&workspace_id, &run_id, exit_code, now_ms, &NoFaults)
                    .map_err(RuntimeError::from)
            }
        })
        .await
    }

    pub async fn chat_dispatch_fail(
        &self,
        workspace_id: String,
        run_id: String,
        reason: String,
        exit_code: Option<i64>,
        now_ms: i64,
        token: CancellationToken,
    ) -> Result<(), RuntimeError> {
        self.run_chats(move |chats| {
            if token.is_cancelled() {
                Err(RuntimeError::Cancelled)
            } else {
                chats
                    .fail_dispatch(
                        &workspace_id,
                        &run_id,
                        &reason,
                        exit_code,
                        now_ms,
                        &NoFaults,
                    )
                    .map_err(RuntimeError::from)
            }
        })
        .await
    }

    pub async fn chat_dispatch_reclaim_running(
        &self,
        workspace_id: String,
        max_attempts: i64,
        now_ms: i64,
    ) -> Result<Vec<String>, RuntimeError> {
        self.run_chats(move |chats| {
            chats
                .reclaim_running_dispatches(&workspace_id, max_attempts, now_ms, &NoFaults)
                .map_err(RuntimeError::from)
        })
        .await
    }
}
