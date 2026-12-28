//! Whether this computer's folder can hold a file another computer made.
use std::path::Path;

use crate::reconcile::is_access_marker;
use crate::search_policy::{SearchPolicySnapshot, resolve_effective_policy};

/// Why a file stays in History and out of this computer's folder.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SetAsideReason {
    /// The disk can't use the file's name, or that of a folder it is in.
    Name,
    /// This computer's file rules or protected storage policy leave it out.
    Rules,
}

impl SetAsideReason {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Name => "name",
            Self::Rules => "rules",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "name" => Some(Self::Name),
            "rules" => Some(Self::Rules),
            _ => None,
        }
    }
}

/// Why a file synced to `path` stays out of the folder at `root`, if it does.
/// A protected file (`secret`) and a folder marker follow no files rule, and
/// rules that can't be read leave nothing out.
pub fn set_aside_reason(
    root: &Path,
    path: &str,
    secret: bool,
    policy: &SearchPolicySnapshot,
) -> Option<SetAsideReason> {
    if !name_fits(root, path) {
        return Some(SetAsideReason::Name);
    }
    // An unavailable volume capability is a local placement rule, never
    // permission to fall back to a plaintext sibling. Re-evaluate on each
    // pass so moving to a supported disk can bring the file back.
    #[cfg(windows)]
    if secret && !dohc_windows_files::in_place::supports_protected_pulls(root).unwrap_or(false) {
        return Some(SetAsideReason::Rules);
    }
    let tracked = secret
        || is_access_marker(path)
        || policy.is_degraded()
        || resolve_effective_policy(
            path,
            policy.files_policy.as_deref(),
            policy.visibility_policy.as_deref(),
        )
        .tracked;
    (!tracked).then_some(SetAsideReason::Rules)
}

/// Whether the folder at `root` can hold a file named `path`.
///
/// On Windows a name shaped like a generated short name (`report~1.pdf`) can
/// reach another file, so it only fits where the disk already stores a file
/// under exactly that name.
pub fn name_fits(root: &Path, path: &str) -> bool {
    let shortened = cfg!(windows) && has_short_name(path);
    !name_is_impossible(path) && (!shortened || crate::folder_names::stored_at(root, path))
}

/// Whether no file on this computer's disk can have `path` as its name.
pub fn name_is_impossible(path: &str) -> bool {
    path.split('/').any(|segment| {
        if cfg!(windows) {
            windows_refuses(segment)
        } else if cfg!(target_os = "macos") {
            segment.encode_utf16().count() > 255
        } else {
            segment.len() > 255
        }
    })
}

/// Whether a name in `path` is shaped like one Windows makes for a longer one.
pub fn has_short_name(path: &str) -> bool {
    path.split('/').any(is_short_name)
}

fn windows_refuses(segment: &str) -> bool {
    segment.encode_utf16().count() > 255
        || segment.ends_with(['.', ' '])
        || segment
            .chars()
            .any(|c| c < ' ' || matches!(c, '<' | '>' | ':' | '"' | '\\' | '|' | '?' | '*'))
        || is_device_name(segment)
}

/// Whether Windows opens a device for this name: `nul`, `COM1.txt`.
pub(crate) fn is_device_name(segment: &str) -> bool {
    let base = segment.split('.').next().unwrap_or(segment);
    let base = base.trim_end_matches(' ').to_ascii_lowercase();
    matches!(
        base.as_str(),
        "con" | "prn" | "aux" | "nul" | "conin$" | "conout$" | "clock$"
    ) || ["com", "lpt"].into_iter().any(|prefix| {
        base.strip_prefix(prefix).is_some_and(|number| {
            number.chars().count() == 1
                && number
                    .chars()
                    .any(|c| matches!(c, '1'..='9' | '¹' | '²' | '³'))
        })
    })
}

/// The desktop's `^[^.\s]{1,8}~\d+(?:\.[^.\s]{1,3})?$`, trailing dots and
/// spaces aside.
pub(crate) fn is_short_name(segment: &str) -> bool {
    let name = segment.trim_end_matches(['.', ' ']);
    let (base, extension) = name
        .split_once('.')
        .map_or((name, None), |(base, extension)| (base, Some(extension)));
    let plain = |text: &str| {
        !text
            .chars()
            .any(|c| c == '.' || c.is_whitespace() || c == '\u{feff}')
    };
    base.rsplit_once('~').is_some_and(|(stem, digits)| {
        (1..=8).contains(&stem.encode_utf16().count())
            && plain(stem)
            && !digits.is_empty()
            && digits.bytes().all(|byte| byte.is_ascii_digit())
    }) && extension.is_none_or(|ext| (1..=3).contains(&ext.encode_utf16().count()) && plain(ext))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every name the desktop refuses to write on Windows is set aside, or a
    /// pulled page holding one would stop there. Keep in step with "Check B"
    /// in `packages/workspace-core/src/paths.test.ts`.
    #[test]
    fn windows_names_the_desktop_refuses_are_set_aside() {
        for name in [
            "a:b",
            "file.txt:stream",
            "nul",
            "NUL.md",
            "NUL .txt",
            "com1.tar.gz",
            "COM¹.txt",
            "lpt9",
            "conin$",
            "clock$.md",
            "What?.md",
            "a*b",
            "say \"hi\".md",
            "a<b>.md",
            "a|b",
            "ends.",
            "ends ",
            "tab\t.md",
            "C:foo",
            "nul.",
            "CON.md.txt",
            "conout$.md",
            "CLOCK$",
        ] {
            assert!(windows_refuses(name), "{name:?}");
        }
        assert!(windows_refuses(&"n".repeat(256)));
        for path in ["docs/nul.md", "a/b:stream/c.md"] {
            assert_eq!(name_is_impossible(path), cfg!(windows), "{path:?}");
        }
        assert!(name_is_impossible(&format!("{}/a.md", "n".repeat(256))));
        assert!(has_short_name("LONGDI~1/notes.md"));
        for name in [
            "report~1.pdf",
            "names~1",
            "notes~12.md",
            "PROGRA~1",
            "DOHC~12345",
        ] {
            assert!(is_short_name(name), "{name:?}");
            assert!(!windows_refuses(name), "{name:?}");
        }
        for name in [
            "note.md",
            "console.md",
            "com10.txt",
            "a~b.md",
            "longer-than-eight~1.md",
            "notes~1.markdown",
            "~1.md",
            ".env",
            "日本語.md",
        ] {
            assert!(!windows_refuses(name) && !is_short_name(name), "{name:?}");
        }
    }

    #[test]
    fn a_rule_leaves_out_files_but_not_protected_ones_or_markers() {
        let scratch = dohc_engine_testkit::ScratchDir::new().expect("scratch");
        let root = scratch.path();
        std::fs::create_dir(root.join(".dohc")).expect("folder");
        std::fs::write(
            root.join(".dohc/files.toml"),
            "[[rule]]\npath = \"renders/**\"\ntracked = false\n",
        )
        .expect("rules");
        let policy = crate::search_policy::read_engine_search_policy(root);
        let reason = |path, secret| set_aside_reason(root, path, secret, &policy);
        assert_eq!(reason("renders/a.png", false), Some(SetAsideReason::Rules));
        assert_eq!(reason("renders/.env", true), None);
        assert_eq!(reason("renders/.dohc-access", false), None);
        assert_eq!(reason("notes/a.md", false), None);

        std::fs::write(root.join(".dohc/files.toml"), "not toml [").expect("rules");
        let broken = crate::search_policy::read_engine_search_policy(root);
        assert!(broken.is_degraded());
        let long = "n".repeat(300);
        let reason = |path| set_aside_reason(root, path, false, &broken);
        assert_eq!(reason("renders/a.png"), None);
        assert_eq!(reason(&long), Some(SetAsideReason::Name));
    }

    #[cfg(windows)]
    #[test]
    fn unknown_storage_leaves_only_protected_files_out() {
        let scratch = dohc_engine_testkit::ScratchDir::new().expect("scratch");
        let root = scratch.path().join("unavailable");
        let policy = crate::search_policy::read_engine_search_policy(&root);
        assert_eq!(
            set_aside_reason(&root, "config.env", true, &policy),
            Some(SetAsideReason::Rules)
        );
        assert_eq!(set_aside_reason(&root, "notes.txt", false, &policy), None);
    }

    #[cfg(windows)]
    #[test]
    fn a_short_name_fits_only_where_the_disk_stores_it() {
        let scratch = dohc_engine_testkit::ScratchDir::new().expect("scratch");
        let policy = crate::search_policy::read_engine_search_policy(scratch.path());
        let reason = || set_aside_reason(scratch.path(), "report~1.pdf", false, &policy);
        assert_eq!(reason(), Some(SetAsideReason::Name));
        std::fs::write(scratch.path().join("report~1.pdf"), "mine").expect("file");
        assert_eq!(reason(), None);
    }
}
