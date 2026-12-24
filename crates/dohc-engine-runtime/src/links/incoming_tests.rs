use super::*;
use crate::links::{incoming, resolver::Resolver};

#[test]
fn incoming_read_model_isolates_populated_workspaces_with_colliding_ids() {
    // Authoritative file_objects makes IDs globally unique. This SQL fixture
    // tests the read boundary with collisions that normal writes cannot create.
    let c = rusqlite::Connection::open_in_memory().unwrap();
    c.execute_batch("CREATE TABLE path_aliases(workspace_id,version_id,object_id,path);
        CREATE INDEX idx_path_aliases_workspace_object ON path_aliases(workspace_id,object_id);
        CREATE TABLE link_sources(workspace_id,version_id,object_id,index_key,status,parser_generation);
        CREATE TABLE link_pending(workspace_id,version_id,object_id);
        CREATE TABLE link_occurrence_keys(workspace_id,version_id,object_id,index_key,ordinal,key_kind,key);
        CREATE INDEX link_occurrence_probe ON link_occurrence_keys(workspace_id,version_id,key_kind,key,object_id,ordinal);
        CREATE TABLE links(workspace_id,version_id,object_id,index_key,ordinal,kind);
        CREATE TABLE link_index_state(workspace_id,version_id,seed_phase,parser_generation);").unwrap();
    for (ws, literal) in [("ws", "target"), ("other", "foreign")] {
        for (object, path) in [("a", "source.md"), ("t", "target.md")] {
            c.execute(
                "INSERT INTO path_aliases VALUES(?1,'main',?2,?3)",
                params![ws, object, path],
            )
            .unwrap();
        }
        c.execute(
            "INSERT INTO link_sources VALUES(?1,'main','a','certified','indexed',?2)",
            params![ws, PARSER_GENERATION],
        )
        .unwrap();
        c.execute(
            "INSERT INTO links VALUES(?1,'main','a','certified',0,'wikilink')",
            [ws],
        )
        .unwrap();
        c.execute(
            "INSERT INTO link_occurrence_keys VALUES(?1,'main','a','certified',0,'stem',?2)",
            params![ws, literal],
        )
        .unwrap();
        c.execute(
            "INSERT INTO link_index_state VALUES(?1,'main','ready',?2)",
            params![ws, PARSER_GENERATION],
        )
        .unwrap();
    }
    c.execute(
        "INSERT INTO path_aliases VALUES('other','main','t','elsewhere/target.md')",
        [],
    )
    .unwrap();
    let main = Resolver::new(Resolver::paths_for_version(&c, "ws", "main").unwrap());
    let other = Resolver::new(Resolver::paths_for_version(&c, "other", "main").unwrap());
    assert_eq!(main.resolve("notes/source.md", "target"), Some("target.md"));
    assert_eq!(other.resolve("notes/source.md", "target"), None);
    assert_eq!(
        incoming::candidates(&c, "ws", "main", "target.md", &["wikilink"])
            .unwrap()
            .sources,
        vec![("a".into(), "source.md".into())]
    );
    assert!(
        incoming::candidates(&c, "other", "main", "target.md", &["wikilink"])
            .unwrap()
            .sources
            .is_empty()
    );
    assert_eq!(
        incoming::candidates(&c, "other", "main", "foreign.md", &["wikilink"])
            .unwrap()
            .sources,
        vec![("a".into(), "source.md".into())]
    );
    assert!(
        incoming::candidates(&c, "ws", "main", "foreign.md", &["wikilink"])
            .unwrap()
            .sources
            .is_empty()
    );
    c.execute(
        "UPDATE link_sources SET status='unindexed' WHERE workspace_id='other'",
        [],
    )
    .unwrap();
    assert_eq!(
        incoming::candidates(&c, "ws", "main", "target.md", &["wikilink"])
            .unwrap()
            .sources
            .len(),
        1
    );
    let other = incoming::candidates(&c, "other", "main", "target.md", &["wikilink"]).unwrap();
    assert!(other.sources.is_empty());
    assert_eq!(other.unchecked, vec!["source.md"]);
}
