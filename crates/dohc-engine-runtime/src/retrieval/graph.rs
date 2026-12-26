use super::text::{
    MAX_NEIGHBOR_SNIPPET_CHARS, MAX_TITLE_CHARS, ParsedQuery, collapse_whitespace,
    extract_best_snippet, strip_markdown_frontmatter, truncate_chars,
};
use super::{
    LiveFileHead, RetrievalEdgeDirection, RetrievalEdgeKind, RetrievalHit, RetrievalKind,
    RetrievalNeighbor, RetrievalNeighborVia, RetrievalRelatedEdge, SCHEMA_TEXT_CAP_BYTES,
    load_file_body_capped, redact_text_for_policy, resolve_live_file_head,
    resolve_live_file_head_by_path, resolve_live_file_title,
};
use crate::links::PARSER_GENERATION;
use crate::links::path_keys;
use crate::links::resolver::Resolver;
use crate::search::SearchError;
use crate::search::policy::SearchPolicySnapshot;
use dohc_engine_domain::parse_collection_schema;
use dohc_engine_files::search_text::extract_search_text;
use rusqlite::{Connection, OptionalExtension, params};
use std::collections::{HashMap, HashSet};
use tokio_util::sync::CancellationToken;

const GRAPH_SEED_CAP: usize = 8;
const MAX_OUTGOING_LINKS_PER_SEED: usize = 16;
const MAX_INCOMING_LINK_CANDIDATES_PER_SEED: usize = 24;
const MAX_RELATIONS_PER_SEED: usize = 12;
const MAX_CHAT_LINKS_PER_SEED: usize = 8;
const MAX_RELATED_PER_HIT: usize = 4;
const MAX_NEIGHBORS: usize = 5;
const MAX_VIA_PER_NEIGHBOR: usize = 3;
const NEIGHBOR_BODY_CAP_BYTES: i64 = 64 * 1024;

#[derive(Debug, Clone)]
struct GraphNode {
    id: String,
    kind: RetrievalKind,
    title: String,
    path: Option<String>,
    object_id: Option<String>,
    collection_path: Option<String>,
    record_id: Option<String>,
    thread_id: Option<String>,
    snippet: String,
}

#[derive(Debug, Clone)]
struct DiscoveredEdge {
    edge: RetrievalEdgeKind,
    direction: RetrievalEdgeDirection,
    field: Option<String>,
    target: GraphNode,
}

pub(crate) struct GraphExpansionOutcome {
    pub neighbors: Vec<RetrievalNeighbor>,
    pub links_building: bool,
}

fn edge_priority(edge: RetrievalEdgeKind) -> u8 {
    match edge {
        RetrievalEdgeKind::Relation => 5,
        RetrievalEdgeKind::Wikilink => 4,
        RetrievalEdgeKind::Markdown => 4,
        RetrievalEdgeKind::ChatLinkedFile => 3,
        RetrievalEdgeKind::ChatMention => 2,
        RetrievalEdgeKind::CollectionMember => 1,
    }
}

fn edge_weight(edge: RetrievalEdgeKind) -> f64 {
    match edge {
        RetrievalEdgeKind::Relation => 1.5,
        RetrievalEdgeKind::Wikilink | RetrievalEdgeKind::Markdown => 1.25,
        RetrievalEdgeKind::ChatLinkedFile => 1.15,
        RetrievalEdgeKind::ChatMention => 1.0,
        RetrievalEdgeKind::CollectionMember => 0.85,
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn expand_graph_neighborhood(
    conn: &Connection,
    policy: &SearchPolicySnapshot,
    workspace_id: &str,
    version_id: &str,
    resolver: &Resolver,
    query: &ParsedQuery,
    hits: &mut [RetrievalHit],
    token: &CancellationToken,
) -> Result<GraphExpansionOutcome, SearchError> {
    // The caller only expands non-empty hits from a healthy policy.
    let links_building = !crate::links::index_ready(conn, workspace_id, version_id)?;
    let graph = GraphRead {
        conn,
        policy,
        workspace_id,
        version_id,
        resolver,
        query,
    };

    let direct_ids: HashSet<String> = hits.iter().map(|hit| hit.id.clone()).collect();
    let mut node_cache: HashMap<String, GraphNode> = HashMap::new();
    let mut neighbor_scores: HashMap<String, (f64, Vec<RetrievalNeighborVia>, GraphNode)> =
        HashMap::new();

    let seed_count = hits.len().min(GRAPH_SEED_CAP);
    for (seed_rank, hit) in hits.iter_mut().take(seed_count).enumerate() {
        if token.is_cancelled() {
            return Ok(GraphExpansionOutcome {
                neighbors: Vec::new(),
                links_building,
            });
        }
        let seed_weight = 1.0 / ((seed_rank as f64) + 1.0).sqrt();
        let mut raw_edges: Vec<DiscoveredEdge> = Vec::new();

        match hit.kind {
            RetrievalKind::Page | RetrievalKind::Record => {
                if let (Some(object_id), Some(path)) =
                    (hit.object_id.as_deref(), hit.path.as_deref())
                {
                    graph.collect_outgoing_links(
                        object_id,
                        path,
                        &mut node_cache,
                        &mut raw_edges,
                    )?;
                    graph.collect_incoming_links(
                        object_id,
                        path,
                        &mut node_cache,
                        &mut raw_edges,
                    )?;
                    graph.collect_chats_for_file(object_id, &mut node_cache, &mut raw_edges)?;
                }
                if hit.kind == RetrievalKind::Record {
                    if let Some(record_id) = hit.record_id.as_deref() {
                        graph.collect_record_relations(
                            record_id,
                            &mut node_cache,
                            &mut raw_edges,
                        )?;
                    }
                    if let Some(collection_path) = hit.collection_path.as_deref() {
                        graph.collect_parent_collection(
                            collection_path,
                            &mut node_cache,
                            &mut raw_edges,
                        )?;
                    }
                }
            }
            RetrievalKind::Collection => {
                if hit.collection_kind == Some(super::RetrievalCollectionKind::Document)
                    && let Some(collection_path) = hit.collection_path.as_deref()
                {
                    graph.collect_collection_records(
                        collection_path,
                        &mut node_cache,
                        &mut raw_edges,
                    )?;
                }
            }
            RetrievalKind::Chat => {
                if let Some(thread_id) = hit.thread_id.as_deref() {
                    graph.collect_files_for_chat(thread_id, &mut node_cache, &mut raw_edges)?;
                }
            }
        }

        let mut seen_related = HashSet::new();
        raw_edges.retain(|edge| {
            if edge.target.id == hit.id {
                return false;
            }
            seen_related.insert((
                edge.target.id.clone(),
                edge.edge,
                edge.direction,
                edge.field.clone(),
            ))
        });

        raw_edges.sort_by(|a, b| {
            edge_priority(b.edge)
                .cmp(&edge_priority(a.edge))
                .then_with(|| a.target.id.cmp(&b.target.id))
                .then_with(|| a.field.cmp(&b.field))
        });

        for discovered in raw_edges.iter().take(MAX_RELATED_PER_HIT) {
            hit.related.push(RetrievalRelatedEdge {
                kind: discovered.target.kind,
                edge: discovered.edge,
                direction: discovered.direction,
                field: discovered.field.clone(),
                title: discovered.target.title.clone(),
                path: discovered.target.path.clone(),
                object_id: discovered.target.object_id.clone(),
                collection_path: discovered.target.collection_path.clone(),
                record_id: discovered.target.record_id.clone(),
                thread_id: discovered.target.thread_id.clone(),
            });
        }

        // Related edges keep both directions and distinct fields. Ranking
        // counts each kind only once per seed, even after the via list fills.
        let mut scored = HashSet::new();
        for discovered in raw_edges {
            if direct_ids.contains(&discovered.target.id)
                || !scored.insert((discovered.target.id.clone(), discovered.edge))
            {
                continue;
            }
            let contribution = seed_weight * edge_weight(discovered.edge);
            let entry = neighbor_scores
                .entry(discovered.target.id.clone())
                .or_insert_with(|| (0.0, Vec::new(), discovered.target.clone()));
            let bridge_bonus = if entry.1.is_empty() { 0.0 } else { 0.75 };
            entry.0 += contribution + bridge_bonus;
            if entry.1.len() < MAX_VIA_PER_NEIGHBOR {
                entry.1.push(RetrievalNeighborVia {
                    from_id: hit.id.clone(),
                    from_title: hit.title.clone(),
                    edge: discovered.edge,
                    direction: discovered.direction,
                    field: discovered.field,
                });
            }
        }
    }

    let mut ranked_neighbors: Vec<(f64, Vec<RetrievalNeighborVia>, GraphNode)> =
        neighbor_scores.into_values().collect();
    ranked_neighbors.sort_by(|a, b| {
        b.0.total_cmp(&a.0)
            .then_with(|| b.1.len().cmp(&a.1.len()))
            .then_with(|| a.2.id.cmp(&b.2.id))
    });

    let neighbors = ranked_neighbors
        .into_iter()
        .take(MAX_NEIGHBORS)
        .map(|(_, via, node)| RetrievalNeighbor {
            id: node.id,
            kind: node.kind,
            title: node.title,
            path: node.path,
            object_id: node.object_id,
            collection_path: node.collection_path,
            record_id: node.record_id,
            thread_id: node.thread_id,
            snippet: if node.snippet.is_empty() {
                None
            } else {
                Some(node.snippet)
            },
            via,
        })
        .collect();

    Ok(GraphExpansionOutcome {
        neighbors,
        links_building,
    })
}

struct GraphRead<'a> {
    conn: &'a Connection,
    policy: &'a SearchPolicySnapshot,
    workspace_id: &'a str,
    version_id: &'a str,
    resolver: &'a Resolver,
    query: &'a ParsedQuery,
}

impl GraphRead<'_> {
    fn hydrate_file_node(
        &self,
        head: &LiveFileHead,
        cache: &mut HashMap<String, GraphNode>,
    ) -> Result<GraphNode, SearchError> {
        let Self {
            conn,
            policy,
            resolver,
            workspace_id,
            version_id,
            query,
        } = *self;
        let record_meta: Option<(Option<String>, String)> = conn
            .prepare_cached(
                "SELECT record_id, collection_path FROM collection_records \
             WHERE workspace_id = ?1 AND version_id = ?2 AND object_id = ?3 \
             LIMIT 1",
            )?
            .query_row(params![workspace_id, version_id, head.object_id], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
            .optional()?;

        let (id, kind, collection_path, record_id) = match record_meta {
            Some((Some(rid), coll)) => (
                format!("record:{rid}"),
                RetrievalKind::Record,
                Some(coll),
                Some(rid),
            ),
            _ => (
                format!("page:{}", head.object_id),
                RetrievalKind::Page,
                None,
                None,
            ),
        };

        if let Some(existing) = cache.get(&id) {
            return Ok(existing.clone());
        }

        let raw_body =
            load_file_body_capped(conn, head.blob_sha256.as_deref(), NEIGHBOR_BODY_CAP_BYTES)?;
        let searchable_body = raw_body
            .as_deref()
            .map(|text| extract_search_text(&head.path, text));

        let title = resolve_live_file_title(
            conn,
            policy,
            Some(resolver),
            workspace_id,
            version_id,
            head,
            searchable_body.as_deref(),
        )?;

        let snippet_source = match (kind, searchable_body.as_deref()) {
            (RetrievalKind::Record, Some(body)) => strip_markdown_frontmatter(body),
            (_, Some(body)) => body,
            _ => "",
        };
        let redacted_snippet =
            redact_text_for_policy(snippet_source, Some(&head.path), policy, Some(resolver));
        let snippet = extract_best_snippet(&redacted_snippet, query, MAX_NEIGHBOR_SNIPPET_CHARS);

        let node = GraphNode {
            id: id.clone(),
            kind,
            title,
            path: Some(head.path.clone()),
            object_id: Some(head.object_id.clone()),
            collection_path,
            record_id,
            thread_id: None,
            snippet,
        };
        cache.insert(id, node.clone());
        Ok(node)
    }

    fn hydrate_chat_node(
        &self,
        thread_id: &str,
        cache: &mut HashMap<String, GraphNode>,
    ) -> Result<Option<GraphNode>, SearchError> {
        let Self {
            conn,
            policy,
            resolver,
            workspace_id,
            query,
            ..
        } = *self;
        let id = format!("chat:{thread_id}");
        if let Some(existing) = cache.get(&id) {
            return Ok(Some(existing.clone()));
        }

        struct ChatNodeRow {
            stored_title: String,
            linked_object_id: Option<String>,
            channel_id: Option<String>,
            first_body: Option<String>,
            channel_valid: i64,
        }
        let row = conn
        .prepare_cached(
            "SELECT t.title, t.linked_object_id, t.channel_id, \
                    (SELECT substr(m.body, 1, 8192) FROM chat_messages m \
                     WHERE m.workspace_id = t.workspace_id AND m.thread_id = t.thread_id \
                     ORDER BY m.created_at_ms, m.message_id LIMIT 1), \
                    CASE WHEN t.channel_id IS NULL THEN 1 \
                         ELSE EXISTS(SELECT 1 FROM chat_channels ch \
                                     WHERE ch.workspace_id = t.workspace_id AND ch.channel_id = t.channel_id \
                                     AND NOT EXISTS(SELECT 1 FROM chat_channel_placeholders p \
                                                    WHERE p.workspace_id = ch.workspace_id AND p.channel_id = ch.channel_id)) \
                    END \
             FROM chat_threads t \
             WHERE t.workspace_id = ?1 AND t.thread_id = ?2",
        )?
        .query_row(params![workspace_id, thread_id], |r| {
            Ok(ChatNodeRow {
                stored_title: r.get(0)?,
                linked_object_id: r.get(1)?,
                channel_id: r.get(2)?,
                first_body: r.get(3)?,
                channel_valid: r.get(4)?,
            })
        })
        .optional()?;

        let Some(ChatNodeRow {
            stored_title,
            linked_object_id,
            channel_id,
            first_body,
            channel_valid,
        }) = row
        else {
            return Ok(None);
        };
        if linked_object_id.is_some() == channel_id.is_some() || channel_valid != 1 {
            return Ok(None);
        }

        let redacted_stored = redact_text_for_policy(&stored_title, None, policy, Some(resolver));
        let redacted_body = first_body
            .as_deref()
            .map(|body| redact_text_for_policy(body, None, policy, Some(resolver)));
        let title = truncate_chars(
            &crate::search::index::display_title_for(&redacted_stored, redacted_body.as_deref()),
            MAX_TITLE_CHARS,
        );
        let snippet = redacted_body
            .as_deref()
            .map(|body| extract_best_snippet(body, query, MAX_NEIGHBOR_SNIPPET_CHARS))
            .unwrap_or_default();

        let node = GraphNode {
            id: id.clone(),
            kind: RetrievalKind::Chat,
            title,
            path: None,
            object_id: None,
            collection_path: None,
            record_id: None,
            thread_id: Some(thread_id.to_owned()),
            snippet,
        };
        cache.insert(id, node.clone());
        Ok(Some(node))
    }

    fn collect_outgoing_links(
        &self,
        object_id: &str,
        source_path: &str,
        cache: &mut HashMap<String, GraphNode>,
        out: &mut Vec<DiscoveredEdge>,
    ) -> Result<(), SearchError> {
        let Self {
            conn,
            policy,
            resolver,
            workspace_id,
            version_id,
            ..
        } = *self;
        let index_key: Option<String> = conn
            .prepare_cached(
                "SELECT s.index_key FROM link_sources s \
             WHERE s.workspace_id = ?1 AND s.version_id = ?2 AND s.object_id = ?3 \
               AND s.status = 'indexed' AND s.parser_generation = ?4 \
               AND NOT EXISTS(SELECT 1 FROM link_pending p \
                              WHERE p.workspace_id = s.workspace_id \
                                AND p.version_id = s.version_id \
                                AND p.object_id = s.object_id)",
            )?
            .query_row(
                params![workspace_id, version_id, object_id, PARSER_GENERATION],
                |row| row.get(0),
            )
            .optional()?;
        let Some(index_key) = index_key else {
            return Ok(());
        };

        let mut stmt = conn.prepare_cached(
            "SELECT literal, kind FROM links \
         WHERE workspace_id = ?1 AND version_id = ?2 AND object_id = ?3 AND index_key = ?4 \
         ORDER BY ordinal LIMIT ?5",
        )?;
        let rows = stmt
            .query_map(
                params![
                    workspace_id,
                    version_id,
                    object_id,
                    index_key,
                    MAX_OUTGOING_LINKS_PER_SEED as i64
                ],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
            )?
            .collect::<rusqlite::Result<Vec<_>>>()?;

        for (literal, kind) in rows {
            let resolved = crate::links::query::resolve(resolver, source_path, &literal, &kind);
            let Some(target_path) = resolved else {
                continue;
            };
            if target_path == source_path {
                continue;
            }
            let Some(head) = resolve_live_file_head_by_path(
                conn,
                policy,
                workspace_id,
                version_id,
                target_path,
            )?
            else {
                continue;
            };
            out.push(DiscoveredEdge {
                edge: if kind == "markdown" {
                    RetrievalEdgeKind::Markdown
                } else {
                    RetrievalEdgeKind::Wikilink
                },
                direction: RetrievalEdgeDirection::Out,
                field: None,
                target: self.hydrate_file_node(&head, cache)?,
            });
        }
        Ok(())
    }

    fn collect_incoming_links(
        &self,
        target_object_id: &str,
        target_path: &str,
        cache: &mut HashMap<String, GraphNode>,
        out: &mut Vec<DiscoveredEdge>,
    ) -> Result<(), SearchError> {
        let Self {
            conn,
            policy,
            resolver,
            workspace_id,
            version_id,
            ..
        } = *self;
        let keys =
            serde_json::to_string(&path_keys(target_path)).expect("path keys serialize to JSON");
        let mut stmt = conn.prepare_cached(
            "SELECT DISTINCT k.object_id, l.literal, l.kind \
         FROM json_each(?3) probe \
         CROSS JOIN link_occurrence_keys k INDEXED BY link_occurrence_probe \
           ON k.workspace_id = ?1 AND k.version_id = ?2 \
          AND k.key_kind = json_extract(probe.value, '$[0]') \
          AND k.key = json_extract(probe.value, '$[1]') \
         JOIN link_sources s \
           ON s.workspace_id = k.workspace_id AND s.version_id = k.version_id \
          AND s.object_id = k.object_id AND s.index_key = k.index_key \
         JOIN links l \
           ON l.workspace_id = k.workspace_id AND l.version_id = k.version_id \
          AND l.object_id = k.object_id AND l.index_key = k.index_key AND l.ordinal = k.ordinal \
         WHERE s.status = 'indexed' AND s.parser_generation = ?4 \
           AND k.object_id <> ?5 \
           AND NOT EXISTS(SELECT 1 FROM link_pending p \
                          WHERE p.workspace_id = s.workspace_id \
                            AND p.version_id = s.version_id \
                            AND p.object_id = s.object_id) \
         LIMIT ?6",
        )?;
        let rows = stmt
            .query_map(
                params![
                    workspace_id,
                    version_id,
                    keys,
                    PARSER_GENERATION,
                    target_object_id,
                    MAX_INCOMING_LINK_CANDIDATES_PER_SEED as i64
                ],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                    ))
                },
            )?
            .collect::<rusqlite::Result<Vec<_>>>()?;

        for (source_object_id, literal, kind) in rows {
            let Some(head) =
                resolve_live_file_head(conn, policy, workspace_id, version_id, &source_object_id)?
            else {
                continue;
            };
            let resolved = crate::links::query::resolve(resolver, &head.path, &literal, &kind);
            if resolved != Some(target_path) {
                continue;
            }
            out.push(DiscoveredEdge {
                edge: if kind == "markdown" {
                    RetrievalEdgeKind::Markdown
                } else {
                    RetrievalEdgeKind::Wikilink
                },
                direction: RetrievalEdgeDirection::In,
                field: None,
                target: self.hydrate_file_node(&head, cache)?,
            });
        }
        Ok(())
    }

    fn collect_record_relations(
        &self,
        record_id: &str,
        cache: &mut HashMap<String, GraphNode>,
        out: &mut Vec<DiscoveredEdge>,
    ) -> Result<(), SearchError> {
        let Self {
            conn,
            policy,
            workspace_id,
            version_id,
            ..
        } = *self;
        let mut out_stmt = conn.prepare_cached(
            "SELECT e.field_name, r.object_id \
         FROM collection_relation_edges e \
         JOIN collection_records r \
           ON r.workspace_id = e.workspace_id AND r.version_id = e.version_id \
          AND r.record_id = e.target_record_id \
         WHERE e.workspace_id = ?1 AND e.version_id = ?2 AND e.source_record_id = ?3 \
         LIMIT ?4",
        )?;
        let outgoing = out_stmt
            .query_map(
                params![
                    workspace_id,
                    version_id,
                    record_id,
                    MAX_RELATIONS_PER_SEED as i64
                ],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
            )?
            .collect::<rusqlite::Result<Vec<_>>>()?;

        for (field_name, target_object_id) in outgoing {
            let Some(head) =
                resolve_live_file_head(conn, policy, workspace_id, version_id, &target_object_id)?
            else {
                continue;
            };
            out.push(DiscoveredEdge {
                edge: RetrievalEdgeKind::Relation,
                direction: RetrievalEdgeDirection::Out,
                field: Some(field_name),
                target: self.hydrate_file_node(&head, cache)?,
            });
        }

        let mut in_stmt = conn.prepare_cached(
            "SELECT e.field_name, r.object_id \
         FROM collection_relation_edges e \
         JOIN collection_records r \
           ON r.workspace_id = e.workspace_id AND r.version_id = e.version_id \
          AND r.record_id = e.source_record_id \
         WHERE e.workspace_id = ?1 AND e.version_id = ?2 AND e.target_record_id = ?3 \
         LIMIT ?4",
        )?;
        let incoming = in_stmt
            .query_map(
                params![
                    workspace_id,
                    version_id,
                    record_id,
                    MAX_RELATIONS_PER_SEED as i64
                ],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
            )?
            .collect::<rusqlite::Result<Vec<_>>>()?;

        for (field_name, source_object_id) in incoming {
            let Some(head) =
                resolve_live_file_head(conn, policy, workspace_id, version_id, &source_object_id)?
            else {
                continue;
            };
            out.push(DiscoveredEdge {
                edge: RetrievalEdgeKind::Relation,
                direction: RetrievalEdgeDirection::In,
                field: Some(field_name),
                target: self.hydrate_file_node(&head, cache)?,
            });
        }
        Ok(())
    }

    fn collect_parent_collection(
        &self,
        collection_path: &str,
        cache: &mut HashMap<String, GraphNode>,
        out: &mut Vec<DiscoveredEdge>,
    ) -> Result<(), SearchError> {
        let Self {
            conn,
            policy,
            resolver,
            workspace_id,
            version_id,
            ..
        } = *self;
        let schema_path: Option<String> = conn
            .prepare_cached(
                "SELECT schema_path FROM collections \
             WHERE workspace_id = ?1 AND version_id = ?2 AND collection_path = ?3",
            )?
            .query_row(params![workspace_id, version_id, collection_path], |row| {
                row.get(0)
            })
            .optional()?;
        let Some(schema_path) = schema_path else {
            return Ok(());
        };
        let Some(head) =
            resolve_live_file_head_by_path(conn, policy, workspace_id, version_id, &schema_path)?
        else {
            return Ok(());
        };
        let id = format!("collection:document:{collection_path}");
        let node = if let Some(existing) = cache.get(&id) {
            existing.clone()
        } else {
            let schema_yaml =
                load_file_body_capped(conn, head.blob_sha256.as_deref(), SCHEMA_TEXT_CAP_BYTES)?
                    .unwrap_or_default();
            let parsed = parse_collection_schema(&schema_yaml);
            let fallback_title = collection_path
                .rsplit('/')
                .next()
                .unwrap_or(collection_path)
                .to_owned();
            let title = parsed
                .schema
                .name
                .as_deref()
                .map(|name| redact_text_for_policy(name, Some(&head.path), policy, Some(resolver)))
                .map(|name| collapse_whitespace(&name))
                .filter(|name| !name.is_empty())
                .unwrap_or(fallback_title);
            let node = GraphNode {
                id: id.clone(),
                kind: RetrievalKind::Collection,
                title: truncate_chars(&title, MAX_TITLE_CHARS),
                path: Some(head.path),
                object_id: Some(head.object_id),
                collection_path: Some(collection_path.to_owned()),
                record_id: None,
                thread_id: None,
                snippet: String::new(),
            };
            cache.insert(id, node.clone());
            node
        };
        out.push(DiscoveredEdge {
            edge: RetrievalEdgeKind::CollectionMember,
            direction: RetrievalEdgeDirection::Out,
            field: None,
            target: node,
        });
        Ok(())
    }

    fn collect_collection_records(
        &self,
        collection_path: &str,
        cache: &mut HashMap<String, GraphNode>,
        out: &mut Vec<DiscoveredEdge>,
    ) -> Result<(), SearchError> {
        let Self {
            conn,
            policy,
            workspace_id,
            version_id,
            ..
        } = *self;
        let mut stmt = conn.prepare_cached(
            "SELECT object_id FROM collection_records \
         WHERE workspace_id = ?1 AND version_id = ?2 AND collection_path = ?3 \
           AND record_id IS NOT NULL \
         ORDER BY file_path LIMIT 6",
        )?;
        let object_ids = stmt
            .query_map(params![workspace_id, version_id, collection_path], |row| {
                row.get::<_, String>(0)
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;

        for object_id in object_ids {
            let Some(head) =
                resolve_live_file_head(conn, policy, workspace_id, version_id, &object_id)?
            else {
                continue;
            };
            out.push(DiscoveredEdge {
                edge: RetrievalEdgeKind::CollectionMember,
                direction: RetrievalEdgeDirection::In,
                field: None,
                target: self.hydrate_file_node(&head, cache)?,
            });
        }
        Ok(())
    }

    fn collect_chats_for_file(
        &self,
        object_id: &str,
        cache: &mut HashMap<String, GraphNode>,
        out: &mut Vec<DiscoveredEdge>,
    ) -> Result<(), SearchError> {
        let Self {
            conn, workspace_id, ..
        } = *self;
        let mut linked_stmt = conn.prepare_cached(
            "SELECT thread_id FROM chat_threads \
         WHERE workspace_id = ?1 AND linked_object_id = ?2 \
         ORDER BY updated_at_ms DESC, thread_id LIMIT ?3",
        )?;
        let linked_threads = linked_stmt
            .query_map(
                params![workspace_id, object_id, MAX_CHAT_LINKS_PER_SEED as i64],
                |row| row.get::<_, String>(0),
            )?
            .collect::<rusqlite::Result<Vec<_>>>()?;

        for thread_id in linked_threads {
            if let Some(node) = self.hydrate_chat_node(&thread_id, cache)? {
                out.push(DiscoveredEdge {
                    edge: RetrievalEdgeKind::ChatLinkedFile,
                    direction: RetrievalEdgeDirection::In,
                    field: None,
                    target: node,
                });
            }
        }

        let mut mention_stmt = conn.prepare_cached(
            "SELECT DISTINCT ca.thread_id FROM chat_attachments ca \
         JOIN chat_messages m \
           ON m.workspace_id = ca.workspace_id AND m.thread_id = ca.thread_id \
          AND m.message_id = ca.message_id \
         WHERE ca.workspace_id = ?1 AND ca.object_id = ?2 \
         ORDER BY ca.created_at_ms DESC, ca.attachment_id DESC LIMIT ?3",
        )?;
        let mentioned_threads = mention_stmt
            .query_map(
                params![workspace_id, object_id, MAX_CHAT_LINKS_PER_SEED as i64],
                |row| row.get::<_, String>(0),
            )?
            .collect::<rusqlite::Result<Vec<_>>>()?;

        for thread_id in mentioned_threads {
            if let Some(node) = self.hydrate_chat_node(&thread_id, cache)? {
                out.push(DiscoveredEdge {
                    edge: RetrievalEdgeKind::ChatMention,
                    direction: RetrievalEdgeDirection::In,
                    field: None,
                    target: node,
                });
            }
        }
        Ok(())
    }

    fn collect_files_for_chat(
        &self,
        thread_id: &str,
        cache: &mut HashMap<String, GraphNode>,
        out: &mut Vec<DiscoveredEdge>,
    ) -> Result<(), SearchError> {
        let Self {
            conn,
            policy,
            workspace_id,
            version_id,
            ..
        } = *self;
        let thread_meta: Option<(Option<String>, Option<String>)> = conn
            .prepare_cached(
                "SELECT linked_object_id, channel_id FROM chat_threads \
             WHERE workspace_id = ?1 AND thread_id = ?2",
            )?
            .query_row(params![workspace_id, thread_id], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
            .optional()?;
        let Some((linked_object_id, channel_id)) = thread_meta else {
            return Ok(());
        };

        if let Some(object_id) = linked_object_id
            && let Some(head) =
                resolve_live_file_head(conn, policy, workspace_id, version_id, &object_id)?
        {
            out.push(DiscoveredEdge {
                edge: RetrievalEdgeKind::ChatLinkedFile,
                direction: RetrievalEdgeDirection::Out,
                field: None,
                target: self.hydrate_file_node(&head, cache)?,
            });
        }

        let mut attachment_objects: Vec<String> = {
            let mut stmt = conn.prepare_cached(
                "SELECT DISTINCT ca.object_id FROM chat_attachments ca \
             JOIN chat_messages m \
               ON m.workspace_id = ca.workspace_id AND m.thread_id = ca.thread_id \
              AND m.message_id = ca.message_id \
             WHERE ca.workspace_id = ?1 AND ca.thread_id = ?2 AND ca.object_id IS NOT NULL \
             ORDER BY ca.created_at_ms DESC, ca.attachment_id DESC LIMIT ?3",
            )?;
            stmt.query_map(
                params![workspace_id, thread_id, MAX_CHAT_LINKS_PER_SEED as i64],
                |row| row.get(0),
            )?
            .collect::<rusqlite::Result<Vec<_>>>()?
        };

        if let Some(channel_id) = channel_id {
            let mut stmt = conn.prepare_cached(
                "SELECT file_key FROM chat_conversation_file_links \
             WHERE workspace_id = ?1 AND channel_id = ?2 AND thread_id = ?3 AND invalid = 0 \
             ORDER BY mentioned_at_ms DESC, attachment_id DESC LIMIT ?4",
            )?;
            let conv_objects = stmt
                .query_map(
                    params![
                        workspace_id,
                        channel_id,
                        thread_id,
                        MAX_CHAT_LINKS_PER_SEED as i64
                    ],
                    |row| row.get::<_, String>(0),
                )?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            attachment_objects.extend(conv_objects);
        }

        let mut seen_objects = HashSet::new();
        for object_id in attachment_objects {
            if !seen_objects.insert(object_id.clone()) {
                continue;
            }
            let Some(head) =
                resolve_live_file_head(conn, policy, workspace_id, version_id, &object_id)?
            else {
                continue;
            };
            out.push(DiscoveredEdge {
                edge: RetrievalEdgeKind::ChatMention,
                direction: RetrievalEdgeDirection::Out,
                field: None,
                target: self.hydrate_file_node(&head, cache)?,
            });
        }
        Ok(())
    }
}
