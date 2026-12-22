use std::{collections::hash_map::RandomState, hash::BuildHasher};

/// The desktop graph's wikilink precedence, over the active version's aliases.
/// Each path is stored once. The indexes hold only its number, sorted by the
/// hash of the key it answers to, so a large home's lookup stays small.
pub(crate) struct Resolver {
    text: String,
    ends: Vec<usize>,
    hasher: RandomState,
    folded: Vec<Slot>,
    stems: Vec<Slot>,
    extensionless: Vec<Slot>,
}

/// A key's hash and the number of a path with that key.
type Slot = (u32, u32);

enum Match<'a> {
    Missing,
    Ambiguous,
    One(&'a str),
}

impl<'a> Match<'a> {
    fn one(self) -> Option<&'a str> {
        match self {
            Match::One(path) => Some(path),
            Match::Missing | Match::Ambiguous => None,
        }
    }
}

fn folded_key(path: &str) -> String {
    path.to_lowercase()
}

fn extensionless_key(path: &str) -> String {
    without_extension(path).to_lowercase()
}

fn stem_key(path: &str) -> String {
    let bare = without_extension(path);
    bare.rsplit('/').next().unwrap_or(bare).to_lowercase()
}

fn hash(hasher: &RandomState, key: &str) -> u32 {
    hasher.hash_one(key) as u32
}

pub(crate) fn without_extension(path: &str) -> &str {
    let name = path.rsplit('/').next().unwrap_or(path);
    match name.rfind('.') {
        Some(i) if i > 0 => &path[..path.len() - name.len() + i],
        _ => path,
    }
}

fn markdown_extension(path: &str) -> bool {
    let name = path
        .trim_end_matches('/')
        .rsplit('/')
        .next()
        .unwrap_or(path);
    name.rfind('.').filter(|i| *i > 0).is_some_and(|i| {
        let ext = &name[i + 1..];
        matches!(ext.to_ascii_lowercase().as_str(), "md" | "markdown" | "mdx")
    })
}

fn decode(raw: &str) -> String {
    let mut bytes = Vec::with_capacity(raw.len());
    let input = raw.as_bytes();
    let mut i = 0;
    while i < input.len() {
        if input[i] == b'%' {
            let Some(pair) = input.get(i + 1..i + 3) else {
                return raw.into();
            };
            if !pair.iter().all(u8::is_ascii_hexdigit) {
                return raw.into();
            }
            let hex = |digit: u8| match digit {
                b'0'..=b'9' => digit - b'0',
                b'a'..=b'f' => digit - b'a' + 10,
                _ => digit - b'A' + 10,
            };
            let byte = (hex(pair[0]) << 4) | hex(pair[1]);
            bytes.push(byte);
            i += 3;
        } else {
            bytes.push(input[i]);
            i += 1;
        }
    }
    String::from_utf8(bytes).unwrap_or_else(|_| raw.into())
}

// Rust trim includes U+0085 and excludes U+FEFF; JavaScript trim does the reverse.
pub(super) fn target(raw: &str) -> Option<String> {
    let raw = raw.trim();
    let raw = raw.split('#').next()?;
    let raw = match raw.find('?') {
        Some(i) if i > 0 => &raw[..i],
        _ => raw,
    }
    .trim();
    if raw.is_empty()
        || raw.contains(['\0', '\\'])
        || raw.starts_with("//")
        || raw.split_once(':').is_some_and(|(scheme, _)| {
            scheme.starts_with(|c: char| c.is_ascii_alphabetic())
                && scheme
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'))
        })
    {
        return None;
    }
    Some(decode(raw))
}

/// The path a click opens when no unique alias exists.
pub(super) fn creation_path(source: &str, raw: &str, kind: &str) -> Option<String> {
    let target = target(raw)?;
    let relative = target.trim_start_matches('/');
    if target.contains('\\')
        || target.chars().any(char::is_control)
        || target.starts_with("//")
        || relative.as_bytes().get(1) == Some(&b':')
    {
        return None;
    }
    let directory = source.rsplit_once('/').map_or("", |(dir, _)| dir);
    let rooted_wikilink = kind == "wikilink"
        && target.contains('/')
        && !target.starts_with("./")
        && !target.starts_with("../");
    let candidate = if target.starts_with('/') || directory.is_empty() || rooted_wikilink {
        target.trim_start_matches('/').to_owned()
    } else {
        format!("{directory}/{target}")
    };
    let mut prefix = String::new();
    for part in candidate
        .split('/')
        .filter(|part| !matches!(*part, "" | "." | ".."))
    {
        if !prefix.is_empty() {
            prefix.push('/');
        }
        prefix.push_str(part);
        if !dohc_engine_files::materialize::creation_segment_is_safe(part)
            || dohc_engine_files::policy::classify_engine_file_path(&prefix)
                != dohc_engine_files::policy::PathClassification::Tracked
        {
            return None;
        }
    }
    let mut path = super::normalize_path(&candidate)?;
    if path.is_empty() {
        return None;
    }
    if (kind == "wikilink" || without_extension(&path) == path) && !markdown_extension(&path) {
        path.push_str(".md");
    }
    if !path
        .split('/')
        .all(dohc_engine_files::materialize::creation_segment_is_safe)
        || dohc_engine_files::policy::classify_engine_file_path(&path)
            != dohc_engine_files::policy::PathClassification::Tracked
    {
        return None;
    }
    Some(path)
}

impl Resolver {
    pub(crate) fn paths_for_version(
        conn: &rusqlite::Connection,
        ws: &str,
        version: &str,
    ) -> Result<Vec<String>, dohc_engine_storage::StorageError> {
        let mut stmt = conn
            .prepare_cached("SELECT path FROM path_aliases WHERE workspace_id=?1 AND version_id=?2")
            .map_err(super::sql)?;
        let paths = stmt
            .query_map(rusqlite::params![ws, version], |r| r.get(0))
            .map_err(super::sql)?
            .collect::<Result<Vec<String>, _>>()
            .map_err(super::sql)?;
        Ok(paths)
    }

    pub(crate) fn new(paths: impl IntoIterator<Item = String>) -> Self {
        let paths = paths.into_iter();
        let count = paths.size_hint().0;
        let mut index = Self {
            text: String::new(),
            ends: Vec::with_capacity(count),
            hasher: RandomState::new(),
            folded: Vec::with_capacity(count),
            stems: Vec::with_capacity(count),
            extensionless: Vec::with_capacity(count),
        };
        for path in paths {
            let number = u32::try_from(index.ends.len()).expect("fewer than 2^32 paths");
            index
                .folded
                .push((hash(&index.hasher, &folded_key(&path)), number));
            index
                .stems
                .push((hash(&index.hasher, &stem_key(&path)), number));
            index
                .extensionless
                .push((hash(&index.hasher, &extensionless_key(&path)), number));
            index.text.push_str(&path);
            index.ends.push(index.text.len());
        }
        index.text.shrink_to_fit();
        index.ends.shrink_to_fit();
        for slots in [
            &mut index.folded,
            &mut index.stems,
            &mut index.extensionless,
        ] {
            slots.sort_unstable();
            slots.shrink_to_fit();
        }
        index
    }

    /// The heap this lookup holds.
    pub(super) fn bytes(&self) -> usize {
        self.text.capacity()
            + self.ends.capacity() * size_of::<usize>()
            + (self.folded.capacity() + self.stems.capacity() + self.extensionless.capacity())
                * size_of::<Slot>()
    }

    fn path(&self, number: u32) -> &str {
        let number = number as usize;
        let start = number.checked_sub(1).map_or(0, |before| self.ends[before]);
        &self.text[start..self.ends[number]]
    }

    /// The slots sharing `key`'s hash. Callers compare the real keys.
    fn slots<'s>(&self, slots: &'s [Slot], key: &str) -> &'s [Slot] {
        let hash = hash(&self.hasher, key);
        let slots = &slots[slots.partition_point(|slot| slot.0 < hash)..];
        &slots[..slots.partition_point(|slot| slot.0 == hash)]
    }

    /// The one path among `slots` whose `key_of` is `key`.
    fn unique(&self, slots: &[Slot], key_of: fn(&str) -> String, key: &str) -> Match<'_> {
        let mut found = Match::Missing;
        for &(_, number) in slots {
            let path = self.path(number);
            if key_of(path) != key {
                continue;
            }
            match found {
                Match::One(first) if first != path => return Match::Ambiguous,
                _ => found = Match::One(path),
            }
        }
        found
    }

    fn lookup(&self, candidate: &str) -> Option<&str> {
        let mut path = super::normalize_path(candidate)?;
        if path.is_empty() {
            return None;
        }
        if candidate.ends_with('/') {
            path.push('/');
        }
        let key = folded_key(&path);
        // An exact path has the same folded key, so it is among these slots.
        let slots = self.slots(&self.folded, &key);
        slots
            .iter()
            .map(|slot| self.path(slot.1))
            .find(|known| *known == path)
            .or_else(|| self.unique(slots, folded_key, &key).one())
    }

    fn family(&self, candidate: &str) -> Option<&str> {
        if let Some(path) = self.lookup(candidate) {
            return Some(path);
        }
        if !markdown_extension(candidate) {
            for ext in ["md", "markdown", "mdx"] {
                if let Some(path) = self.lookup(&format!("{candidate}.{ext}")) {
                    return Some(path);
                }
            }
        }
        let key = candidate.to_lowercase();
        self.unique(
            self.slots(&self.extensionless, &key),
            extensionless_key,
            &key,
        )
        .one()
    }

    pub(crate) fn resolve_markdown(&self, source: &str, raw: &str) -> Option<&str> {
        let target = target(raw)?;
        let directory = source.rsplit_once('/').map_or("", |(dir, _)| dir);
        let candidate = if target.starts_with('/') || directory.is_empty() {
            target.trim_start_matches('/').to_owned()
        } else {
            format!("{directory}/{target}")
        };
        let mut normalized = super::normalize_path(&candidate)?;
        if target.ends_with('/') {
            normalized.push('/');
        }
        self.family(&normalized)
    }

    pub(crate) fn resolve(&self, source: &str, raw: &str) -> Option<&str> {
        let target = target(raw)?;
        let directory = source.rsplit_once('/').map_or("", |(dir, _)| dir);
        let relative = if directory.is_empty() {
            target.clone()
        } else {
            format!("{directory}/{target}")
        };
        if target.starts_with('/') {
            self.family(target.trim_start_matches('/'))
        } else if target.starts_with("./") || target.starts_with("../") {
            let mut path = super::normalize_path(&relative)?;
            if target.ends_with('/') {
                path.push('/');
            }
            self.family(&path)
        } else if target.contains('/') {
            self.family(&target)
        } else {
            let relative = super::normalize_path(&relative)?;
            if let Some(path) = self.family(&relative) {
                return Some(path);
            }
            let key = target.to_lowercase();
            match self.unique(self.slots(&self.stems, &key), stem_key, &key) {
                Match::Missing => {}
                found => return found.one(),
            }
            markdown_extension(&target)
                .then(|| self.family(&target))
                .flatten()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn creation_rejects_paths_that_escape_or_corrupt_the_workspace() {
        for (literal, kind) in [
            ("C%3A/Windows/x", "wikilink"),
            ("%5C%5Chost%5Cshare%5Cx.bat", "markdown"),
            ("x%00y", "wikilink"),
            (".dohc/engine/x", "wikilink"),
            ("x.md:evil", "wikilink"),
            ("notes/x.md%3Aevil", "markdown"),
        ] {
            assert_eq!(creation_path("source.md", literal, kind), None, "{literal}");
        }
    }

    #[test]
    fn creation_rejects_decoded_secret_segment() {
        assert_eq!(
            creation_path("source.md", "notes/%2Eenv/x", "markdown"),
            None
        );
    }

    #[cfg(windows)]
    #[test]
    fn creation_rejects_windows_device_and_short_names() {
        for literal in [
            "CON.txt",
            "NUL .txt",
            "COM¹.md",
            "report~1.pdf",
            "ab~1.x~y",
            "ab~x~1.md",
            "😀😀😀😀~1.md",
            "notes/LPT9/new.md",
        ] {
            assert_eq!(
                creation_path("source.md", literal, "markdown"),
                None,
                "{literal}"
            );
        }
    }

    #[test]
    fn creation_allows_nested_shared_with_me() {
        assert_eq!(
            creation_path("source.md", "notes/shared-with-me/new", "wikilink"),
            Some("notes/shared-with-me/new.md".into())
        );
        assert_eq!(
            creation_path("notes/source.md", "./shared-with-me/new", "markdown"),
            Some("notes/shared-with-me/new.md".into())
        );
        assert_eq!(
            creation_path("source.md", "shared-with-me/new", "wikilink"),
            None
        );
    }

    #[test]
    fn an_ambiguous_name_resolves_to_nothing_instead_of_falling_back() {
        let paths = ["sub/a.md", "report.md", "x/report.md.md", "y/report.md.md"];
        let resolve = |paths: &[&str]| {
            Resolver::new(paths.iter().map(|path| (*path).to_owned()))
                .resolve("sub/a.md", "report.md")
                .map(str::to_owned)
        };
        assert_eq!(resolve(&paths), None);
        assert_eq!(resolve(&paths[..3]).as_deref(), Some("x/report.md.md"));
        assert_eq!(resolve(&paths[..2]).as_deref(), Some("report.md"));
        assert_eq!(resolve(&[]), None);
    }

    #[test]
    fn shared_resolver_cases() {
        let fixture: serde_json::Value = serde_json::from_str(include_str!("parity.json")).unwrap();
        for case in fixture["resolve"].as_array().unwrap() {
            let paths = case["paths"]
                .as_array()
                .map(|paths| {
                    paths
                        .iter()
                        .map(|path| path.as_str().unwrap().to_owned())
                        .collect::<Vec<_>>()
                })
                .unwrap_or_else(|| {
                    let mut paths = vec![case["source"].as_str().unwrap().to_owned()];
                    if let Some(target) = case["target"].as_str() {
                        paths.push(target.to_owned());
                    }
                    paths
                });
            let index = Resolver::new(paths);
            let resolve = if case["kind"] == "markdown" {
                Resolver::resolve_markdown
            } else {
                Resolver::resolve
            };
            assert_eq!(
                resolve(
                    &index,
                    case["source"].as_str().unwrap(),
                    case["literal"].as_str().unwrap()
                ),
                case["target"].as_str(),
                "{}",
                case["name"]
            );
        }
    }
}
