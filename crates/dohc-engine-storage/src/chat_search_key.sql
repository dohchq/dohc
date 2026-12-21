-- Headers and messages share one FTS5 table. Find every matching rowid
-- by workspace, thread and message without scanning the unindexed columns.
CREATE INDEX idx_engine_search_chat_key
    ON engine_search_chat_messages_fts_content(c0,c1,c2);
