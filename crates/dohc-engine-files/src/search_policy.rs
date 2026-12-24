//! Shared search visibility policy: the path floor, the `.dohc/*.toml` rule parser,
//! the effective-policy resolver, and the **fail-closed** policy reader.
//!
//! Ports `enginePathFloor.ts` (the `tracked`/`ignored`/`secret` floor),
//! `effectivePolicy.ts` (glob validation + matching, TOML rule parsing,
//! effective-policy resolution), and the TS `readEngineSearchPolicySync` /
//! `pathIsSearchIndexed`.
//!
//! `tests/effective_policy.rs` asserts the `effectivePolicy.ts` port against a
//! fixture regenerated from the live TypeScript oracle and drift-checked by the
//! Rust gate. TypeScript is canonical: a disagreement is fixed here.
//!
//! ## The fail-closed contract
//!
//! An absent `.dohc/files.toml` / `.dohc/visibility.toml` is a valid
//! configuration: defaults apply. A policy file that exists but cannot be read
//! or parsed must never widen search. A diagnostic is recorded and, while the
//! file is present, no file is searchable: `path_is_search_indexed` returns
//! `false`, and the query path returns an empty result, not `None`, so the
//! caller cannot fall back to an unfiltered scan. This covers file search
//! only. A broken file policy never disables chat search, which these files
//! do not govern; see `index.rs` and `query.rs`.
//!
//! Reserved names share the capture floor's Unicode folding on every host.
//! On-disk trailing aliases remain platform-specific.

use crate::floor::{ENGINE_STORAGE_SEGMENT, fold_segment, has_ignored_segment, normalize_segment};
use crate::folder_names::folder_key;
use std::path::Path;

/// The desktop policy reader's cap (`MAX_WORKSPACE_SETTINGS_FILE_BYTES`, 256
/// KiB). A file the desktop accepts and applies must not be treated as broken
/// here, or search would silently pause on a policy both layers consider valid.
pub const POLICY_FILE_MAX_BYTES: u64 = 256 * 1024;

const SHARED_WITH_ME_ROOT: &str = "shared-with-me";

/// The path floor a search-visibility decision starts from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PathFloor {
    /// Ordinary workspace content the engine owns.
    Tracked,
    /// Engine-internal / reserved / traversal / absolute — never searchable.
    Ignored,
    /// The `.env` secret family — never searchable, never surfaced.
    Secret,
}

/// Decode percent-encoded dots/separators until stable, matching
/// `validateUserWritePath` (`paths.ts`): `%2e`→`.`, `%2f`→`/`, `%5c`→`\`,
/// `%25`→`%`, case-insensitive, so double-encoding (`%252e`→`%2e`→`.`) cannot
/// slip an encoded `.env` / `.dohc` past the floor.
fn percent_decode_stable(input: &str) -> String {
    let mut decoded = input.to_owned();
    loop {
        let next = replace_ci(&decoded, "%25", "%");
        let next = replace_ci(&next, "%2e", ".");
        let next = replace_ci(&next, "%2f", "/");
        let next = replace_ci(&next, "%5c", "\\");
        if next == decoded {
            return decoded;
        }
        decoded = next;
    }
}

/// Case-insensitive literal replace (the needle is ASCII).
fn replace_ci(haystack: &str, needle_lower: &str, replacement: &str) -> String {
    let hay_lower = haystack.to_ascii_lowercase();
    let mut out = String::with_capacity(haystack.len());
    let mut idx = 0usize;
    while idx < haystack.len() {
        if hay_lower[idx..].starts_with(needle_lower) {
            out.push_str(replacement);
            idx = idx.saturating_add(needle_lower.len());
        } else {
            // Advance one full UTF-8 char to never split a multibyte boundary.
            let ch = haystack[idx..].chars().next().unwrap_or('\u{FFFD}');
            out.push(ch);
            idx = idx.saturating_add(ch.len_utf8());
        }
    }
    out
}

/// POSIX absolute, Windows drive-qualified (`C:\`/`C:/`), or UNC (`\\server`).
/// Ports `isAbsolutePathLike` (`paths.ts`) — not `Path::is_absolute`.
fn is_absolute_path_like(path: &str) -> bool {
    if path.starts_with('/') || path.starts_with("\\\\") {
        return true;
    }
    let bytes = path.as_bytes();
    bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'\\' || bytes[2] == b'/')
}

/// The engine path floor. Ports `classifyEngineFilePath` (`enginePathFloor.ts`)
/// with the security-relevant write-admission subset of `validateUserWritePath`
/// (`paths.ts`): null-byte / absolute / traversal / reserved / ignored paths are
/// `Ignored`; the `.env` family is `Secret`; everything else is `Tracked`.
///
/// The Windows host-unsafe admission checks (ADS colon, device names, 8.3
/// aliases) are intentionally not re-litigated here: those reject a path at the
/// write gate, so a
/// stored snapshot path has already cleared them. Re-running them would only
/// hide more (the fail-closed-safe direction); omitting them never surfaces a
/// secret, because the secret/ignored classification below is independent.
pub fn classify_engine_file_path(path: &str) -> PathFloor {
    if path.contains('\0') || is_absolute_path_like(path) {
        return PathFloor::Ignored;
    }
    let decoded = percent_decode_stable(path);
    if is_absolute_path_like(&decoded) {
        return PathFloor::Ignored;
    }
    let forward = decoded.replace('\\', "/");
    // Reject traversal / dots-only segments; collect the kept segments.
    let mut kept: Vec<&str> = Vec::new();
    for segment in forward.split('/') {
        if segment.is_empty() || segment == "." {
            continue;
        }
        if segment == ".." {
            return PathFloor::Ignored;
        }
        if segment.chars().all(|c| c == '.' || c == ' ') {
            // Dots/spaces-only segment: a Win32 `..`/`.` alias, rejected.
            return PathFloor::Ignored;
        }
        kept.push(segment);
    }
    if kept.is_empty() {
        return PathFloor::Ignored;
    }
    let normalized = kept.join("/");
    // Reserved: `.dohc` at any depth OR the `shared-with-me` projection root.
    let first_norm = normalize_segment(kept[0]);
    if first_norm == SHARED_WITH_ME_ROOT || has_ignored_segment(&normalized) {
        return PathFloor::Ignored;
    }
    // Secret: the shared rule (`policy::segments_are_secret`), over search's
    // per-platform normalization (see module docs). Search deliberately does
    // not call `normalized_path_is_secret`, which folds Win32 aliases on every
    // platform — only the rule is shared, so a class added to it reaches
    // search without importing the relay-facing normalization.
    let normalized_segments: Vec<String> = kept
        .iter()
        .map(|segment| {
            #[cfg(windows)]
            {
                segment.trim_end_matches(['.', ' ']).to_lowercase()
            }
            #[cfg(not(windows))]
            {
                segment.to_ascii_lowercase()
            }
        })
        .collect();
    let secret = if crate::policy::has_env_template_basename(&normalized) {
        crate::policy::normalized_path_is_secret(&normalized)
    } else {
        crate::policy::segments_are_secret(&normalized_segments)
    };
    if secret {
        return PathFloor::Secret;
    }
    PathFloor::Tracked
}

// ------------------------------------------------------------------ glob rules

/// A `.dohc/files.toml` rule.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FilesPolicyRule {
    pub path: String,
    pub tracked: Option<bool>,
    pub searchable: Option<bool>,
}

/// A `.dohc/visibility.toml` rule.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VisibilityPolicyRule {
    pub path: String,
    pub visibility: Option<Visibility>,
    pub export: Option<Export>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Visibility {
    Visible,
    Hidden,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Export {
    Included,
    Excluded,
    Redacted,
}

/// Validate the intentionally small policy glob subset (`validatePolicyGlob`,
/// `effectivePolicy.ts`). Returns the failure reason on rejection.
pub fn validate_policy_glob(pattern: &str) -> Result<(), String> {
    if pattern.is_empty() {
        return Err("glob must not be empty".to_owned());
    }
    if pattern.starts_with('/') {
        return Err("glob must be workspace-relative, without a leading slash".to_owned());
    }
    if pattern.starts_with('!') {
        return Err("glob negation is not supported".to_owned());
    }
    if pattern.contains('\\') {
        return Err("glob backslash escapes are not supported".to_owned());
    }
    if pattern.contains(['?', '[', '{', ']', '}']) {
        return Err("glob character classes, braces, and ? are not supported".to_owned());
    }
    let segments: Vec<&str> = pattern.split('/').collect();
    for (index, segment) in segments.iter().enumerate() {
        if segment.is_empty() {
            return Err("glob must not contain empty path segments".to_owned());
        }
        if *segment == ".." {
            return Err("glob must not contain .. segments".to_owned());
        }
        if *segment == "**" {
            if index != segments.len().saturating_sub(1) {
                return Err("** is only supported as the final segment".to_owned());
            }
            continue;
        }
        if segment.contains("**") {
            return Err("** must occupy a complete final segment".to_owned());
        }
        if segment.chars().filter(|c| *c == '*').count() > 1 {
            return Err("only one * is supported per path segment".to_owned());
        }
    }
    Ok(())
}

fn segment_matches(pattern_segment: &str, path_segment: &str) -> bool {
    match pattern_segment.find('*') {
        None => pattern_segment == path_segment,
        Some(star) => {
            let prefix = &pattern_segment[..star];
            let suffix = &pattern_segment[star.saturating_add(1)..];
            path_segment.len() >= prefix.len().saturating_add(suffix.len())
                && path_segment.starts_with(prefix)
                && path_segment.ends_with(suffix)
        }
    }
}

/// Match a policy glob that already passed [`validate_policy_glob`]. Ports
/// `policyGlobMatches` (`effectivePolicy.ts`).
pub fn policy_glob_matches(pattern: &str, path: &str) -> bool {
    if pattern == "**" {
        return !path.is_empty();
    }
    let pattern_segments: Vec<&str> = pattern.split('/').collect();
    let path_segments: Vec<&str> = path.split('/').collect();
    let final_pattern = pattern_segments.last().copied().unwrap_or("");
    if final_pattern == "**" {
        let prefix = &pattern_segments[..pattern_segments.len().saturating_sub(1)];
        if path_segments.len() <= prefix.len() {
            return false;
        }
        return prefix.iter().enumerate().all(|(index, segment)| {
            segment_matches(segment, path_segments.get(index).copied().unwrap_or(""))
        });
    }
    if pattern_segments.len() != path_segments.len() {
        return false;
    }
    pattern_segments.iter().enumerate().all(|(index, segment)| {
        segment_matches(segment, path_segments.get(index).copied().unwrap_or(""))
    })
}

/// A validated policy glob for paths folded by [`folder_key`]. Ports
/// `foldPolicyPath` (`effectivePolicy.ts`).
pub fn fold_policy_glob(pattern: &str) -> String {
    // Folding joins an accent to the letter before it, never to a `*`.
    let folded: Vec<String> = pattern
        .split('/')
        .map(|segment| {
            let parts: Vec<String> = segment.split('*').map(fold_segment).collect();
            parts.join("*")
        })
        .collect();
    folded.join("/")
}

/// The rest of a validated policy glob below `folder`, if it can match anything
/// there.
fn glob_within<'a>(pattern: &'a str, folder: &str) -> Option<&'a str> {
    let mut rest = pattern;
    for name in folder.split('/') {
        if rest == "**" {
            break;
        }
        let (segment, below) = rest.split_once('/')?;
        if !segment_matches(segment, name) {
            return None;
        }
        rest = below;
    }
    Some(rest)
}

// ------------------------------------------------------------------ toml parse

/// The key order the oracle reports one unknown-key error per key in.
///
/// The oracle walks `Object.keys` of the parsed table, so its order is JavaScript
/// property enumeration order (`OrdinaryOwnPropertyKeys`): every ARRAY INDEX key
/// first in ascending numeric order, then every remaining key in insertion order.
/// TOML allows bare integer keys, so a policy file can reach that rule, and the
/// first error is what an agent acting for a user reads back from a rejected policy file.
fn js_property_order(table: &toml::Table) -> Vec<&str> {
    let mut indexed: Vec<(u32, &str)> = Vec::new();
    let mut named: Vec<&str> = Vec::new();
    for key in table.keys() {
        match array_index(key) {
            // Duplicate keys cannot reach here: TOML rejects them as a syntax
            // error, so no two entries share an index and the sort is total.
            Some(index) => indexed.push((index, key.as_str())),
            None => named.push(key.as_str()),
        }
    }
    indexed.sort_unstable_by_key(|(index, _)| *index);
    indexed
        .into_iter()
        .map(|(_, key)| key)
        .chain(named)
        .collect()
}

/// A JavaScript ARRAY INDEX: the canonical decimal form of an integer in
/// `0..=4294967294`. A key that does not round-trip through `ToString(ToUint32)`
/// — `01`, `+1`, `1.0`, `-1` — is an ordinary string key, and so is `4294967295`,
/// which is one past the last index.
fn array_index(key: &str) -> Option<u32> {
    if key.starts_with('+') || (key.len() > 1 && key.starts_with('0')) {
        return None;
    }
    let index: u32 = key.parse().ok()?;
    if index == u32::MAX { None } else { Some(index) }
}

/// Parse `.dohc/files.toml`. Collects all shape errors in one pass (never a
/// partial application), matching `parseFilesPolicy` (`effectivePolicy.ts`).
pub fn parse_files_policy(toml_text: &str) -> Result<Vec<FilesPolicyRule>, Vec<String>> {
    parse_files_policy_diagnostic(toml_text).map_err(|(_, errors)| errors)
}

fn parse_files_policy_diagnostic(
    toml_text: &str,
) -> Result<Vec<FilesPolicyRule>, (DiagnosticReason, Vec<String>)> {
    let mut value = match toml_text.parse::<toml::Table>() {
        Ok(table) => table,
        Err(err) => {
            return Err((
                DiagnosticReason::Invalid,
                vec![format!("invalid TOML: {err}")],
            ));
        }
    };
    if let Some(version) = value.remove("version") {
        let number = version
            .as_integer()
            .map(|value| value as f64)
            .or_else(|| version.as_float());
        if number != Some(1.0) {
            let unsupported = number.is_some_and(|value| {
                value > 1.0 && value <= 9_007_199_254_740_991.0 && value.fract() == 0.0
            });
            let detail = if unsupported {
                "files.toml uses a newer version. Update dohc to read this file.".to_owned()
            } else {
                "files.toml has an invalid version. Set version to 1.".to_owned()
            };
            return Err((
                if unsupported {
                    DiagnosticReason::UnsupportedVersion
                } else {
                    DiagnosticReason::Invalid
                },
                vec![detail],
            ));
        }
    }
    let mut errors: Vec<String> = Vec::new();
    let rule_value = validate_top_level(&value, &mut errors);
    let mut rules: Vec<FilesPolicyRule> = Vec::new();
    if let Some(toml::Value::Array(array)) = rule_value {
        for (index, entry) in array.iter().enumerate() {
            let label = format!("rule {}", index.saturating_add(1));
            let Some(rule) = entry.as_table() else {
                errors.push(format!("{label}: rule entry must be an object"));
                continue;
            };
            for key in js_property_order(rule) {
                if !matches!(key, "path" | "tracked" | "searchable") {
                    errors.push(format!("{label}: unknown key: {key}"));
                }
            }
            let path = validate_rule_path(rule, &label, &mut errors);
            let tracked =
                validate_optional_bool(rule.get("tracked"), &label, "tracked", &mut errors);
            let searchable =
                validate_optional_bool(rule.get("searchable"), &label, "searchable", &mut errors);
            if let (Some(path), Ok(tracked), Ok(searchable)) = (path, tracked, searchable) {
                rules.push(FilesPolicyRule {
                    path,
                    tracked,
                    searchable,
                });
            }
        }
    }
    if errors.is_empty() {
        Ok(rules)
    } else {
        Err((DiagnosticReason::Invalid, errors))
    }
}

/// Parse `.dohc/visibility.toml` (`parseVisibilityPolicy`).
pub fn parse_visibility_policy(toml_text: &str) -> Result<Vec<VisibilityPolicyRule>, Vec<String>> {
    let value = match toml_text.parse::<toml::Table>() {
        Ok(table) => table,
        Err(err) => return Err(vec![format!("invalid TOML: {err}")]),
    };
    let mut errors: Vec<String> = Vec::new();
    let rule_value = validate_top_level(&value, &mut errors);
    let mut rules: Vec<VisibilityPolicyRule> = Vec::new();
    if let Some(toml::Value::Array(array)) = rule_value {
        for (index, entry) in array.iter().enumerate() {
            let label = format!("rule {}", index.saturating_add(1));
            let Some(rule) = entry.as_table() else {
                errors.push(format!("{label}: rule entry must be an object"));
                continue;
            };
            for key in js_property_order(rule) {
                if !matches!(key, "path" | "visibility" | "export") {
                    errors.push(format!("{label}: unknown key: {key}"));
                }
            }
            let path = validate_rule_path(rule, &label, &mut errors);
            let visibility = match rule.get("visibility") {
                None => Ok(None),
                Some(toml::Value::String(s)) if s == "visible" => Ok(Some(Visibility::Visible)),
                Some(toml::Value::String(s)) if s == "hidden" => Ok(Some(Visibility::Hidden)),
                Some(_) => {
                    errors.push(format!(
                        "{label}: visibility must be \"visible\" or \"hidden\""
                    ));
                    Err(())
                }
            };
            let export = match rule.get("export") {
                None => Ok(None),
                Some(toml::Value::String(s)) if s == "included" => Ok(Some(Export::Included)),
                Some(toml::Value::String(s)) if s == "excluded" => Ok(Some(Export::Excluded)),
                Some(toml::Value::String(s)) if s == "redacted" => Ok(Some(Export::Redacted)),
                Some(_) => {
                    errors.push(format!(
                        "{label}: export must be \"included\", \"excluded\", or \"redacted\""
                    ));
                    Err(())
                }
            };
            if let (Some(path), Ok(visibility), Ok(export)) = (path, visibility, export) {
                rules.push(VisibilityPolicyRule {
                    path,
                    visibility,
                    export,
                });
            }
        }
    }
    if errors.is_empty() {
        Ok(rules)
    } else {
        Err(errors)
    }
}

fn validate_top_level<'a>(
    parsed: &'a toml::Table,
    errors: &mut Vec<String>,
) -> Option<&'a toml::Value> {
    for key in js_property_order(parsed) {
        if key != "rule" {
            errors.push(format!("unknown top-level key: {key}"));
        }
    }
    if parsed.len() != 1 || !parsed.contains_key("rule") {
        errors.push("policy must contain exactly one top-level key: rule".to_owned());
    }
    // An absent `rule` key also earns this error, not only a present non-array
    // one: the oracle tests `Array.isArray(parsed.rule)`, so an empty policy
    // file reports both the missing top-level key and the array shape.
    let rule = parsed.get("rule");
    if !rule.is_some_and(|value| value.is_array()) {
        errors.push("rule must be an array of tables".to_owned());
    }
    rule
}

fn validate_rule_path(rule: &toml::Table, label: &str, errors: &mut Vec<String>) -> Option<String> {
    match rule.get("path") {
        Some(toml::Value::String(path)) if !path.is_empty() => match validate_policy_glob(path) {
            Ok(()) => Some(path.clone()),
            Err(reason) => {
                errors.push(format!("{label}: invalid path glob \"{path}\": {reason}"));
                None
            }
        },
        _ => {
            errors.push(format!(
                "{label}: path is required and must be a non-empty string"
            ));
            None
        }
    }
}

fn validate_optional_bool(
    value: Option<&toml::Value>,
    label: &str,
    field: &str,
    errors: &mut Vec<String>,
) -> Result<Option<bool>, ()> {
    match value {
        None => Ok(None),
        Some(toml::Value::Boolean(b)) => Ok(Some(*b)),
        Some(_) => {
            errors.push(format!("{label}: {field} must be a boolean"));
            Err(())
        }
    }
}

// -------------------------------------------------------------- effective policy

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EffectivePolicy {
    pub tracked: bool,
    pub searchable: bool,
    pub visibility: Visibility,
    pub export: Export,
    pub floor: PathFloor,
}

/// Resolve the effective policy for `path` under the given rule sets. Ports
/// `resolveEffectivePolicy` (`effectivePolicy.ts`): the floor short-circuits to
/// fully untracked/hidden when it is not `Tracked`; otherwise last-matching-rule
/// wins per field, files rules then visibility rules, in array order.
pub fn resolve_effective_policy(
    path: &str,
    files_policy: Option<&[FilesPolicyRule]>,
    visibility_policy: Option<&[VisibilityPolicyRule]>,
) -> EffectivePolicy {
    let floor = classify_engine_file_path(path);
    if floor != PathFloor::Tracked {
        return EffectivePolicy {
            tracked: false,
            searchable: false,
            visibility: Visibility::Hidden,
            export: Export::Excluded,
            floor,
        };
    }
    let mut tracked = true;
    let mut searchable = true;
    let mut visibility = Visibility::Visible;
    let mut export = Export::Included;
    for rule in files_policy.unwrap_or(&[]) {
        if !policy_glob_matches(&rule.path, path) {
            continue;
        }
        if let Some(t) = rule.tracked {
            tracked = t;
        }
        if let Some(s) = rule.searchable {
            searchable = s;
        }
    }
    for rule in visibility_policy.unwrap_or(&[]) {
        if !policy_glob_matches(&rule.path, path) {
            continue;
        }
        if let Some(v) = rule.visibility {
            visibility = v;
        }
        if let Some(e) = rule.export {
            export = e;
        }
    }
    EffectivePolicy {
        tracked,
        searchable,
        visibility,
        export,
        floor,
    }
}

// ----------------------------------------------------------- fail-closed reader

/// A diagnostic recorded for a policy file that exists but cannot be read or
/// parsed. Its presence puts FILE search into the fail-closed freeze.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PolicyDiagnostic {
    pub file: &'static str,
    pub reason: DiagnosticReason,
    pub detail: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DiagnosticReason {
    Unreadable,
    UnsupportedVersion,
    Invalid,
}

/// The read snapshot of both policy files. `diagnostics` is empty when both are
/// absent or valid; a non-empty `diagnostics` means FILE search must fail closed.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SearchPolicySnapshot {
    pub files_policy: Option<Vec<FilesPolicyRule>>,
    pub visibility_policy: Option<Vec<VisibilityPolicyRule>>,
    pub diagnostics: Vec<PolicyDiagnostic>,
    /// The same rules for folded paths, on a disk that ignores case.
    folded: Option<FoldedRules>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct FoldedRules {
    files: Option<Vec<FilesPolicyRule>>,
    visibility: Option<Vec<VisibilityPolicyRule>>,
}

impl SearchPolicySnapshot {
    /// Apply these rules under every spelling of a name, as a disk that ignores
    /// case does.
    pub fn ignoring_case(mut self) -> Self {
        let files = self.files_policy.as_ref().map(|rules| {
            let fold = |rule: &FilesPolicyRule| FilesPolicyRule {
                path: fold_policy_glob(&rule.path),
                ..rule.clone()
            };
            rules.iter().map(fold).collect()
        });
        let visibility = self.visibility_policy.as_ref().map(|rules| {
            let fold = |rule: &VisibilityPolicyRule| VisibilityPolicyRule {
                path: fold_policy_glob(&rule.path),
                ..rule.clone()
            };
            rules.iter().map(fold).collect()
        });
        self.folded = Some(FoldedRules { files, visibility });
        self
    }

    /// Whether the rules let dohc start to keep the file at `path`, which
    /// History doesn't have yet. On a disk that ignores case a rule applies
    /// under every spelling of a name. A file History has keeps to
    /// [`resolve_effective_policy`], so another spelling never takes it out.
    /// The path floor isn't consulted.
    pub fn admits_new_file(&self, path: &str) -> bool {
        let tracked = |path: &str, rules: &Option<Vec<FilesPolicyRule>>| {
            let mut last_first = rules.iter().flatten().rev();
            last_first
                .find_map(|rule| {
                    rule.tracked
                        .filter(|_| policy_glob_matches(&rule.path, path))
                })
                .unwrap_or(true)
        };
        tracked(path, &self.files_policy)
            && self
                .folded
                .as_ref()
                .is_none_or(|folded| tracked(&folder_key(path), &folded.files))
    }

    /// Capture cannot interpret the user's narrowing rules yet.
    pub fn holds_file_capture(&self) -> bool {
        self.diagnostics.iter().any(|diagnostic| {
            diagnostic.file == "files.toml"
                && matches!(
                    diagnostic.reason,
                    DiagnosticReason::Unreadable | DiagnosticReason::UnsupportedVersion
                )
        })
    }

    /// Whether the rules could treat something in `folder` otherwise once the
    /// folder is at `renamed`, which is as deep. Rules that can't be read could.
    pub fn tells_apart(&self, folder: &str, renamed: &str) -> bool {
        self.is_degraded() || self.within(folder) != self.within(renamed)
    }

    /// The rules that can match something in `folder`, with their globs from
    /// there on.
    fn within(&self, folder: &str) -> SearchPolicySnapshot {
        let files = self.files_policy.iter().flatten().filter_map(|rule| {
            Some(FilesPolicyRule {
                path: glob_within(&rule.path, folder)?.to_owned(),
                ..rule.clone()
            })
        });
        let visibility = self.visibility_policy.iter().flatten().filter_map(|rule| {
            Some(VisibilityPolicyRule {
                path: glob_within(&rule.path, folder)?.to_owned(),
                ..rule.clone()
            })
        });
        SearchPolicySnapshot {
            files_policy: Some(files.collect()),
            visibility_policy: Some(visibility.collect()),
            diagnostics: Vec::new(),
            folded: None,
        }
    }

    /// Whether FILE search must fail closed (a policy file is broken).
    pub fn is_degraded(&self) -> bool {
        !self.diagnostics.is_empty()
    }
}

enum PolicyRead<T> {
    Rules(Option<Vec<T>>),
    Broken(PolicyDiagnostic),
}

fn read_policy_file<T>(
    root_dir: &Path,
    file_name: &'static str,
    parse: impl FnOnce(&str) -> Result<Vec<T>, (DiagnosticReason, Vec<String>)>,
) -> PolicyRead<T> {
    let broken = |reason: DiagnosticReason, detail: String| {
        PolicyRead::Broken(PolicyDiagnostic {
            file: file_name,
            reason,
            detail,
        })
    };
    let path = root_dir.join(".dohc").join(file_name);
    // `symlink_metadata` does not follow the final symlink, so a symlinked
    // policy file is rejected as unreadable (parity with the TS `lstatSync`
    // symlink refusal) rather than followed off-tree.
    //
    // TOCTOU: this is a stat-then-open double-open (a symlink could be swapped
    // in between), matching the TS `lstatSync`-then-`readFileSync` behavior. It
    // is not a leak vector — the bytes are only ever consumed AS policy, and a
    // non-TOML / oversize / non-file result fails closed (a diagnostic that
    // freezes FILE search), never widens it. Left as-is for TS parity rather
    // than hardened to an open-by-handle read.
    let meta = match std::fs::symlink_metadata(&path) {
        Ok(meta) => meta,
        Err(err) => {
            // Absent = defaults (no diagnostic). Anything else (EACCES/EIO/…) is
            // a policy file we may have failed to read: fail closed.
            if err.kind() == std::io::ErrorKind::NotFound {
                return PolicyRead::Rules(None);
            }
            return broken(DiagnosticReason::Unreadable, describe_io(&err));
        }
    };
    if meta.file_type().is_symlink() || !meta.file_type().is_file() {
        return broken(
            DiagnosticReason::Unreadable,
            "policy file must be a regular file".to_owned(),
        );
    }
    if meta.len() > POLICY_FILE_MAX_BYTES {
        return broken(
            DiagnosticReason::Unreadable,
            format!("policy file exceeds {POLICY_FILE_MAX_BYTES} bytes"),
        );
    }
    let bytes = match std::fs::read(&path) {
        Ok(bytes) => bytes,
        Err(err) => return broken(DiagnosticReason::Unreadable, describe_io(&err)),
    };
    // Non-UTF-8 content is MALFORMED (the user's file is bad), not an access
    // failure: consumers that hold on Unreadable (capture's unknown-policy
    // hold) must not stall forever on a byte-level typo — Invalid routes it
    // to the floor-only rule instead, same as a TOML parse error.
    let text = match String::from_utf8(bytes) {
        Ok(text) => text,
        Err(_) => {
            return broken(
                DiagnosticReason::Invalid,
                "policy file is not valid UTF-8".to_owned(),
            );
        }
    };
    match parse(&text) {
        Ok(rules) => PolicyRead::Rules(Some(rules)),
        Err((reason, errors)) => broken(reason, errors.join("; ")),
    }
}

fn describe_io(err: &std::io::Error) -> String {
    match err.raw_os_error() {
        Some(code) => format!("os error {code}"),
        None => err.kind().to_string(),
    }
}

/// Read `.dohc/files.toml` + `.dohc/visibility.toml` under `root_dir`,
/// fail-closed. Ports `readEngineSearchPolicySync` with the hotfix posture:
/// absent → defaults; exists-but-unreadable/invalid → diagnostic (FILE search
/// frozen), never a silent widen.
pub fn read_engine_search_policy(root_dir: &Path) -> SearchPolicySnapshot {
    let mut snapshot = SearchPolicySnapshot::default();
    match read_policy_file(root_dir, "files.toml", parse_files_policy_diagnostic) {
        PolicyRead::Rules(rules) => snapshot.files_policy = rules,
        PolicyRead::Broken(diag) => snapshot.diagnostics.push(diag),
    }
    match read_policy_file(root_dir, "visibility.toml", |text| {
        parse_visibility_policy(text).map_err(|errors| (DiagnosticReason::Invalid, errors))
    }) {
        PolicyRead::Rules(rules) => snapshot.visibility_policy = rules,
        PolicyRead::Broken(diag) => snapshot.diagnostics.push(diag),
    }
    let has_rules = snapshot.files_policy.is_some() || snapshot.visibility_policy.is_some();
    if has_rules && ignores_case(root_dir) {
        return snapshot.ignoring_case();
    }
    snapshot
}

/// Whether the disk ignores case, asked of the folder the rules are in. When it
/// can't say, the rules apply as if it does.
fn ignores_case(root_dir: &Path) -> bool {
    let other = ENGINE_STORAGE_SEGMENT.to_ascii_uppercase();
    let stored = |name: &str| crate::reconcile::disk_spelling(root_dir, name);
    match (stored(ENGINE_STORAGE_SEGMENT), stored(&other)) {
        (Ok(stored), Ok(other)) => stored.is_some() && stored == other,
        _ => true,
    }
}

/// Whether `path` is search-indexed under `policy`. Ports `pathIsSearchIndexed`:
/// a degraded policy fails closed (`false`); otherwise the
/// path must be tracked and searchable and not hidden (the stricter answer of
/// `files.toml` and `visibility.toml` wins, and on a disk that ignores case the
/// stricter answer for any spelling of the path).
pub fn path_is_search_indexed(policy: &SearchPolicySnapshot, path: &str) -> bool {
    if policy.is_degraded() {
        return false;
    }
    let resolved = resolve_effective_policy(
        path,
        policy.files_policy.as_deref(),
        policy.visibility_policy.as_deref(),
    );
    let shown =
        |rules: &EffectivePolicy| rules.searchable && rules.visibility != Visibility::Hidden;
    // Only `path` itself says whether the file is tracked: what search has,
    // History has.
    resolved.tracked
        && shown(&resolved)
        && policy.folded.as_ref().is_none_or(|folded| {
            shown(&resolve_effective_policy(
                &folder_key(path),
                folded.files.as_deref(),
                folded.visibility.as_deref(),
            ))
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn floor_classifies_env_secret_and_dohc_ignored() {
        assert_eq!(
            classify_engine_file_path("notes/plan.md"),
            PathFloor::Tracked
        );
        assert_eq!(classify_engine_file_path(".env"), PathFloor::Secret);
        assert_eq!(
            classify_engine_file_path("app/.env.local"),
            PathFloor::Secret
        );
        assert_eq!(
            classify_engine_file_path("config/db.env"),
            PathFloor::Secret
        );
        assert_eq!(
            classify_engine_file_path("secrets/.env/nested.md"),
            PathFloor::Secret
        );
        assert_eq!(
            classify_engine_file_path(".dohc/engine/x"),
            PathFloor::Ignored
        );
        assert_eq!(
            classify_engine_file_path("node_modules/p/i.js"),
            PathFloor::Ignored
        );
        assert_eq!(
            classify_engine_file_path("shared-with-me/a/brief.md"),
            PathFloor::Ignored
        );
    }

    #[test]
    fn search_floor_reads_the_shared_secret_rule() {
        for path in [
            ".env",
            "app/.env.local",
            "config/db.env",
            "config/.ENV",
            "deploy/.env.production",
            "secrets/.env/nested.md",
            "notes/plan.md",
            "environments.md",
            "notes/envelope.md",
            "backup/env.bak",
            ".env.example",
            "config/.env.sample ",
            "apps/web/.ENV.Template.",
            ".env.example.local",
            ".env./.env.sample",
        ] {
            assert_eq!(
                classify_engine_file_path(path) == PathFloor::Secret,
                crate::policy::normalized_path_is_secret(path),
                "search floor and the shared secret rule disagree for {path}"
            );
        }
    }

    #[test]
    fn a_rule_can_tell_a_folder_from_its_new_name() {
        let policies = |glob: &str| {
            let rule = format!("[[rule]]\npath = \"{glob}\"\n");
            [
                SearchPolicySnapshot {
                    files_policy: Some(parse_files_policy(&rule).expect("files rule")),
                    ..SearchPolicySnapshot::default()
                },
                SearchPolicySnapshot {
                    visibility_policy: Some(parse_visibility_policy(&rule).expect("rule")),
                    ..SearchPolicySnapshot::default()
                },
            ]
        };
        for (glob, folder, renamed, apart) in [
            ("docs/**", "docs", "Docs", true),
            ("Docs/**", "docs", "Docs", true),
            ("docs/a.md", "docs", "Docs", true),
            ("d*/sub/**", "docs", "Docs", true),
            ("*/private/**", "docs/private", "docs/Private", true),
            ("*/private/**", "docs", "Docs", false),
            ("*ocs/**", "docs", "Docs", false),
            ("*/*.md", "docs", "Docs", false),
            ("**", "docs", "Docs", false),
            ("other/**", "docs", "Docs", false),
            // The folder's own name, which holds no file.
            ("docs", "docs", "Docs", false),
        ] {
            for policy in policies(glob) {
                assert_eq!(
                    policy.tells_apart(folder, renamed),
                    apart,
                    "{glob}: {folder}"
                );
            }
        }
        assert!(!SearchPolicySnapshot::default().tells_apart("docs", "Docs"));
        // Rules for both names, which have to say the same.
        for (other, apart) in [("tracked = false", false), ("searchable = false", true)] {
            let rules = format!(
                "[[rule]]\npath = \"docs/private/**\"\ntracked = false\n\
                 [[rule]]\npath = \"Docs/private/**\"\n{other}\n"
            );
            let policy = SearchPolicySnapshot {
                files_policy: Some(parse_files_policy(&rules).expect("files rules")),
                ..SearchPolicySnapshot::default()
            };
            assert_eq!(policy.tells_apart("docs", "Docs"), apart, "{other}");
        }
    }

    #[test]
    fn a_rule_applies_to_a_new_file_under_any_spelling() {
        let policy = |rules: &str, ignoring_case: bool| {
            let policy = SearchPolicySnapshot {
                files_policy: Some(parse_files_policy(rules).expect("files rules")),
                ..SearchPolicySnapshot::default()
            };
            if ignoring_case {
                policy.ignoring_case()
            } else {
                policy
            }
        };
        let out = "[[rule]]\npath = \"docs/private/**\"\ntracked = false\n";
        for (ignoring_case, path, admitted) in [
            (true, "docs/private/a.md", false),
            (true, "Docs/private/a.md", false),
            (true, "docs/PRIVATE/a.md", false),
            (true, "docs/open/a.md", true),
            (false, "docs/private/a.md", false),
            (false, "Docs/private/a.md", true),
        ] {
            let policy = policy(out, ignoring_case);
            assert_eq!(policy.admits_new_file(path), admitted, "{path}");
        }
        // A rule that tracks some files never lets in more under another
        // spelling than it does as written.
        let only = "[[rule]]\npath = \"**\"\ntracked = false\n\
                    [[rule]]\npath = \"Notes/**\"\ntracked = true\n";
        assert!(policy(only, true).admits_new_file("Notes/a.md"));
        assert!(!policy(only, true).admits_new_file("notes/a.md"));
    }

    #[test]
    fn search_leaves_a_file_out_under_any_spelling() {
        for (files, visibility) in [
            ("searchable = false", None),
            ("", Some("visibility = \"hidden\"")),
        ] {
            let rule = |line: &str| format!("[[rule]]\npath = \"docs/private/**\"\n{line}\n");
            let policy = SearchPolicySnapshot {
                files_policy: Some(parse_files_policy(&rule(files)).expect("files rule")),
                visibility_policy: visibility
                    .map(|line| parse_visibility_policy(&rule(line)).expect("rule")),
                ..SearchPolicySnapshot::default()
            };
            assert!(path_is_search_indexed(&policy, "Docs/private/a.md"));
            let policy = policy.ignoring_case();
            assert!(!path_is_search_indexed(&policy, "Docs/private/a.md"));
            assert!(path_is_search_indexed(&policy, "Docs/a.md"));
        }
    }

    #[test]
    fn degraded_policy_fails_closed() {
        let snapshot = SearchPolicySnapshot {
            files_policy: None,
            visibility_policy: None,
            diagnostics: vec![PolicyDiagnostic {
                file: "files.toml",
                reason: DiagnosticReason::Invalid,
                detail: "boom".to_owned(),
            }],
            ..SearchPolicySnapshot::default()
        };
        // Even a plainly-tracked path is not indexed while degraded.
        assert!(!path_is_search_indexed(&snapshot, "notes/plan.md"));
        assert!(snapshot.tells_apart("docs", "Docs"));
    }
}
