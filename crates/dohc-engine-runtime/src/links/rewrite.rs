use super::{
    parser,
    resolver::{self, Resolver},
};
use std::ops::Range;

/// A wikilink target or a Markdown link destination.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Target {
    pub range: Range<usize>,
    /// The target as written, with a destination's angle brackets.
    pub literal: String,
    /// The target an open note stores, without backslash escapes.
    pub stored: String,
    pub markdown: bool,
}

pub(crate) fn targets(text: &str) -> Option<Vec<Target>> {
    parser::extract(text)
        .ok()?
        .into_iter()
        .map(|o| {
            let literal = text.get(o.destination.clone())?;
            let markdown = o.kind == "markdown";
            let stored = if markdown {
                o.literal
            } else {
                let mut stored = String::new();
                let mut chars = literal.chars();
                while let Some(c) = chars.next() {
                    stored.push(if c == '\\' {
                        chars.next().unwrap_or(c)
                    } else {
                        c
                    });
                }
                stored
            };
            Some(Target {
                literal: literal.into(),
                range: o.destination,
                stored,
                markdown,
            })
        })
        .collect()
}

fn replace(text: &str, mut edits: Vec<(Range<usize>, String)>) -> Option<String> {
    // In [see [[plan]]](plan.md), the outer link starts first but its
    // destination comes last. Keep every range relative to the original text.
    edits.sort_unstable_by_key(|(range, _)| range.start);
    let mut result = String::new();
    let mut start = 0;
    for (range, value) in edits {
        result.push_str(text.get(start..range.start)?);
        result.push_str(&value);
        start = range.end;
    }
    result.push_str(text.get(start..)?);
    Some(result)
}

fn relative_path(source: &str, target: &str) -> String {
    let directory = source
        .rsplit_once('/')
        .map_or("", |(directory, _)| directory);
    let from: Vec<_> = directory
        .split('/')
        .filter(|part| !part.is_empty())
        .collect();
    let to: Vec<_> = target.split('/').collect();
    let common = from.iter().zip(&to).take_while(|(a, b)| a == b).count();
    let parents = "../".repeat(from.len() - common);
    format!(
        "{}{}",
        if parents.is_empty() { "./" } else { &parents },
        to[common..].join("/")
    )
}

fn encoded_path(path: &str) -> String {
    path.replace('%', "%25")
        .replace('#', "%23")
        .replace('?', "%3F")
        .replace(']', "%5D")
        .replace('|', "%7C")
}

/// Percent-encode what a destination cannot hold as written. A bare
/// destination also ends at whitespace and must balance its parentheses.
fn escaped_destination(path: &str, angle: bool) -> String {
    let mut written = String::with_capacity(path.len());
    for c in path.chars() {
        if c.is_control()
            || matches!(c, '%' | '#' | '?' | '<' | '>' | '\\')
            || (!angle && (c.is_whitespace() || matches!(c, '(' | ')')))
        {
            for byte in c.encode_utf8(&mut [0; 4]).bytes() {
                written.push_str(&format!("%{byte:02X}"));
            }
        } else {
            written.push(c);
        }
    }
    written
}

/// Spell a destination that reached the renamed page so it reaches `new`
/// from `source`, keeping its `./`, `../` or `/` form, its angle brackets,
/// its extension or lack of one, and any `#fragment` or `?query`.
fn markdown_destination(
    written: &str,
    source: &str,
    new: &str,
    after: &Resolver,
) -> Option<String> {
    let (angle, written) = match written.strip_prefix('<') {
        Some(inside) => (true, inside.strip_suffix('>')?),
        None => (false, written),
    };
    let cut = written
        .char_indices()
        .find(|&(i, c)| c == '#' || (c == '?' && i > 0))
        .map_or(written.len(), |(i, _)| i);
    let (path, suffix) = written.split_at(cut);
    let path = path.trim();
    let bare = resolver::without_extension(path) == path;
    for name in [bare.then(|| resolver::without_extension(new)), Some(new)]
        .into_iter()
        .flatten()
    {
        let spelled = if path.starts_with('/') {
            format!("/{name}")
        } else {
            let relative = relative_path(source, name);
            match relative.strip_prefix("./") {
                Some(rest) if !path.starts_with("./") => rest.to_owned(),
                _ => relative,
            }
        };
        let escaped = escaped_destination(&spelled, angle);
        if after.resolve_markdown(source, &escaped) == Some(new) {
            return Some(if angle {
                format!("<{escaped}{suffix}>")
            } else {
                format!("{escaped}{suffix}")
            });
        }
    }
    None
}

pub(crate) fn forward(
    text: &str,
    source: &str,
    old: &str,
    new: &str,
    before: &Resolver,
    after: &Resolver,
) -> Option<(String, usize)> {
    let mut edits = Vec::new();
    for target in targets(text)? {
        if target.markdown {
            if before.resolve_markdown(source, &target.stored) == Some(old) {
                let destination = markdown_destination(&target.literal, source, new, after)?;
                edits.push((target.range, destination));
            }
            continue;
        }
        if before.resolve(source, &target.literal) != Some(old) {
            continue;
        }
        let fragment = target
            .literal
            .find('#')
            .map_or("", |i| &target.literal[i..]);
        let name = resolver::target(&target.literal)?;
        let new_name = if resolver::without_extension(&name) == name {
            resolver::without_extension(new)
        } else {
            new
        };
        let mut candidate = if name.starts_with("./") || name.starts_with("../") {
            relative_path(source, new_name)
        } else if name.contains('/') {
            if name.starts_with('/') {
                format!("/{new_name}")
            } else {
                new_name.into()
            }
        } else {
            new_name.rsplit('/').next().unwrap_or(new_name).into()
        };
        candidate = encoded_path(&candidate);
        if after.resolve(source, &candidate) != Some(new) {
            candidate = format!("/{}", encoded_path(new));
        }
        if after.resolve(source, &candidate) != Some(new) {
            return None;
        }
        edits.push((target.range, format!("{candidate}{fragment}")));
    }
    let count = edits.len();
    Some((replace(text, edits)?, count))
}

// Charge frontier steps and matching comparisons across both diff levels.
// Linear scans and containment keep ordinary paragraph insertions cheap.
const DIFF_STEPS: usize = 8_000_000;
fn step(remaining: &mut usize) -> Option<()> {
    *remaining = remaining.checked_sub(1)?;
    Some(())
}

// Myers' bidirectional frontiers find a split using linear memory.
fn bisect<T: PartialEq>(a: &[T], b: &[T], remaining: &mut usize) -> Option<(usize, usize)> {
    let (n, m) = (a.len() as isize, b.len() as isize);
    let limit = (n + m + 1) / 2;
    let offset = limit + 1;
    let mut forward = vec![-1; (2 * limit + 3) as usize];
    let mut reverse = forward.clone();
    forward[(offset + 1) as usize] = 0;
    reverse[(offset + 1) as usize] = 0;
    let delta = n - m;
    let odd = delta % 2 != 0;
    let (mut fs, mut fe, mut rs, mut re) = (0, 0, 0, 0);
    for d in 0..=limit {
        for k in ((-d + fs)..=(d - fe)).step_by(2) {
            step(remaining)?;
            let slot = (offset + k) as usize;
            let mut x = if k == -d || (k != d && forward[slot - 1] < forward[slot + 1]) {
                forward[slot + 1]
            } else {
                forward[slot - 1] + 1
            };
            let mut y = x - k;
            while x < n && y < m && a[x as usize] == b[y as usize] {
                step(remaining)?;
                x += 1;
                y += 1;
            }
            forward[slot] = x;
            if x > n {
                fe += 2;
            } else if y > m {
                fs += 2;
            } else if odd {
                let other = offset + delta - k;
                if other >= 0
                    && other < (reverse.len() as isize)
                    && reverse[other as usize] >= 0
                    && x >= n - reverse[other as usize]
                {
                    return Some((x as usize, y as usize));
                }
            }
        }
        for k in ((-d + rs)..=(d - re)).step_by(2) {
            step(remaining)?;
            let slot = (offset + k) as usize;
            let mut x = if k == -d || (k != d && reverse[slot - 1] < reverse[slot + 1]) {
                reverse[slot + 1]
            } else {
                reverse[slot - 1] + 1
            };
            let mut y = x - k;
            while x < n && y < m && a[(n - x - 1) as usize] == b[(m - y - 1) as usize] {
                step(remaining)?;
                x += 1;
                y += 1;
            }
            reverse[slot] = x;
            if x > n {
                re += 2;
            } else if y > m {
                rs += 2;
            } else if !odd {
                let other = offset + delta - k;
                if other >= 0
                    && other < (forward.len() as isize)
                    && forward[other as usize] >= 0
                    && forward[other as usize] >= n - x
                {
                    let start = forward[other as usize];
                    return Some((start as usize, (start - delta + k) as usize));
                }
            }
        }
    }
    None
}

fn matching<T: PartialEq>(
    a: &[T],
    b: &[T],
    remaining: &mut usize,
) -> Option<Vec<(Range<usize>, usize)>> {
    let prefix = a.iter().zip(b).take_while(|(a, b)| a == b).count();
    let suffix = a[prefix..]
        .iter()
        .rev()
        .zip(b[prefix..].iter().rev())
        .take_while(|(a, b)| a == b)
        .count();
    let mut ranges = Vec::new();
    if prefix > 0 {
        ranges.push((0..prefix, 0));
    }
    let (left, right) = (&a[prefix..a.len() - suffix], &b[prefix..b.len() - suffix]);
    if !left.is_empty() && !right.is_empty() {
        let (x, y) = bisect(left, right, remaining)?;
        if (x, y) != (0, 0) && (x, y) != (left.len(), right.len()) {
            for (r, start) in matching(&left[..x], &right[..y], remaining)? {
                ranges.push((r.start + prefix..r.end + prefix, start + prefix));
            }
            for (r, start) in matching(&left[x..], &right[y..], remaining)? {
                ranges.push((r.start + prefix + x..r.end + prefix + x, start + prefix + y));
            }
        }
    }
    if suffix > 0 {
        ranges.push((a.len() - suffix..a.len(), b.len() - suffix));
    }
    Some(ranges)
}

/// Diff lines first, then characters only inside the changed line hunks.
fn unchanged_ranges(
    before: &str,
    after: &str,
    remaining: &mut usize,
) -> Option<Vec<(Range<usize>, usize)>> {
    let a: Vec<_> = before.split_inclusive('\n').collect();
    let b: Vec<_> = after.split_inclusive('\n').collect();
    let offsets = |lines: &[&str]| {
        std::iter::once(0)
            .chain(lines.iter().scan(0, |sum, line| {
                *sum += line.len();
                Some(*sum)
            }))
            .collect::<Vec<_>>()
    };
    let (ao, bo) = (offsets(&a), offsets(&b));
    let mut ranges = Vec::new();
    let (mut x, mut y) = (0, 0);
    for (r, start) in matching(&a, &b, remaining)?
        .into_iter()
        .chain([(a.len()..a.len(), b.len())])
    {
        let left = &before[ao[x]..ao[r.start]];
        let right = &after[bo[y]..bo[start]];
        // Containment and empty hunks need no frontier search or character arrays.
        if !left.is_empty() && !right.is_empty() {
            if let Some(offset) = right.find(left) {
                ranges.push((ao[x]..ao[r.start], bo[y] + offset));
            } else if let Some(offset) = left.find(right) {
                ranges.push((ao[x] + offset..ao[x] + offset + right.len(), bo[y]));
            } else {
                let chars = |s: &str| {
                    s.char_indices()
                        .map(|(i, _)| i)
                        .chain([s.len()])
                        .collect::<Vec<_>>()
                };
                let (ac, bc) = (chars(left), chars(right));
                for (cr, cs) in matching(
                    &left.chars().collect::<Vec<_>>(),
                    &right.chars().collect::<Vec<_>>(),
                    remaining,
                )? {
                    ranges.push((ao[x] + ac[cr.start]..ao[x] + ac[cr.end], bo[y] + bc[cs]));
                }
            }
        }
        if !r.is_empty() {
            ranges.push((ao[r.start]..ao[r.end], bo[start]));
        }
        (x, y) = (r.end, start + r.len());
    }
    let mut joined: Vec<(Range<usize>, usize)> = Vec::new();
    for (r, start) in ranges {
        if let Some((prior, p)) = joined.last_mut()
            && prior.end == r.start
            && *p + prior.len() == start
        {
            prior.end = r.end;
        } else {
            joined.push((r, start));
        }
    }
    Some(joined)
}
pub(crate) fn map_ranges(
    before: &str,
    after: &str,
    ranges: &[Range<usize>],
) -> Option<Vec<Option<Range<usize>>>> {
    let mut steps = DIFF_STEPS;
    let unchanged = unchanged_ranges(before, after, &mut steps)?;
    Some(
        ranges
            .iter()
            .map(|r| {
                let (source, start) = unchanged
                    .iter()
                    .find(|(source, _)| source.start <= r.start && source.end >= r.end)?;
                let start = start + r.start - source.start;
                Some(start..start + r.len())
            })
            .collect(),
    )
}

pub(crate) fn inverse_budgeted(
    before: &str,
    after: &str,
    head: &str,
) -> Result<Option<String>, ()> {
    let mut remaining = DIFF_STEPS;
    let unchanged = unchanged_ranges(after, head, &mut remaining).ok_or(())?;
    Ok(inverse_in_ranges(before, after, head, unchanged))
}

fn inverse_in_ranges(
    before: &str,
    after: &str,
    head: &str,
    unchanged: Vec<(Range<usize>, usize)>,
) -> Option<String> {
    let originals = targets(before)?;
    let rewritten = targets(after)?;
    if originals.len() != rewritten.len() {
        return None;
    }
    let held = targets(head)?;
    let mut edits = Vec::new();
    for (old, new) in originals.iter().zip(&rewritten) {
        if old.literal == new.literal {
            continue;
        }
        let (range, mapped) = unchanged
            .iter()
            .find(|(range, _)| range.start <= new.range.start && range.end >= new.range.end)?;
        let start = mapped + new.range.start - range.start;
        let mapped_range = start..start + new.range.len();
        if !held
            .iter()
            .any(|target| target.range == mapped_range && target.literal == new.literal)
        {
            return None;
        }
        edits.push((mapped_range, old.literal.clone()));
    }
    replace(head, edits)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn renamed(paths: &[&str], old: &str, new: &str) -> (Resolver, Resolver) {
        let before = Resolver::new(paths.iter().map(|p| (*p).to_owned()));
        let after = Resolver::new(
            paths
                .iter()
                .map(|p| if *p == old { new } else { p })
                .map(str::to_owned),
        );
        (before, after)
    }

    #[test]
    fn nested_destinations_are_renamed_and_undone_in_byte_order() {
        let (before, after) = renamed(&["plan.md", "home.md"], "plan.md", "roadmap.md");
        let body = "[see [[plan]]](plan.md)";
        let (result, count) =
            forward(body, "home.md", "plan.md", "roadmap.md", &before, &after).unwrap();
        assert_eq!(count, 2);
        assert_eq!(result, "[see [[roadmap]]](roadmap.md)");
        assert_eq!(
            inverse_budgeted(body, &result, &result).unwrap().as_deref(),
            Some(body)
        );
    }

    #[test]
    fn a_literal_pipe_in_prose_is_not_a_table_label() {
        let (before, after) = renamed(&["plan.md", "home.md"], "plan.md", "next.md");
        let prose = "See [[plan\\|notes]] for details.";
        assert_eq!(
            forward(prose, "home.md", "plan.md", "next.md", &before, &after).unwrap(),
            (prose.to_owned(), 0)
        );
    }

    #[test]
    fn an_escaped_pipe_alone_cannot_start_a_table() {
        let (before, after) = renamed(&["plan.md", "home.md"], "plan.md", "next.md");
        let body = "See [[plan\\|notes]] for details.\n| --- |";
        assert_eq!(
            forward(body, "home.md", "plan.md", "next.md", &before, &after).unwrap(),
            (body.to_owned(), 0)
        );
    }

    #[test]
    fn indented_delimiters_do_not_turn_prose_into_a_table() {
        let (before, after) = renamed(&["plan.md", "home.md"], "plan.md", "next.md");
        for indent in ["    ", "\t"] {
            let body = format!("| [[plan\\|notes]] |\n{indent}| --- |");
            assert_eq!(
                forward(&body, "home.md", "plan.md", "next.md", &before, &after).unwrap(),
                (body, 0)
            );
        }
    }

    #[test]
    fn a_comment_or_fence_ends_the_table_before_prose() {
        let (before, after) = renamed(&["plan.md", "home.md"], "plan.md", "next.md");
        for boundary in ["<!-- end -->", "```inline```"] {
            let body = format!("| Title |\n| --- |\n{boundary}\nSee [[plan\\|notes]] for details.");
            assert_eq!(
                forward(&body, "home.md", "plan.md", "next.md", &before, &after).unwrap(),
                (body, 0)
            );
        }
    }

    #[test]
    fn a_comment_inside_an_indented_table_cell_keeps_the_next_cell_visible() {
        let (before, after) = renamed(&["plan.md", "home.md"], "plan.md", "next.md");
        let body = "A | B\n--- | ---\n  <!-- note --> | [[plan\\|Title]]";
        assert_eq!(
            forward(body, "home.md", "plan.md", "next.md", &before, &after).unwrap(),
            (body.replace("plan", "next"), 1)
        );
    }

    #[test]
    fn mixed_indentation_keeps_example_headers_out_of_tables() {
        let (before, after) = renamed(&["plan.md", "home.md"], "plan.md", "next.md");
        let body = " \t| [[plan\\|notes]] |\n| --- |";
        assert_eq!(
            forward(body, "home.md", "plan.md", "next.md", &before, &after).unwrap(),
            (body.to_owned(), 0)
        );
    }

    #[test]
    fn inline_code_in_the_first_cell_keeps_later_table_links_visible() {
        let (before, after) = renamed(&["plan.md", "home.md"], "plan.md", "next.md");
        let body = "`key` | [[plan\\|Title]]\n--- | ---\n`value` | [[plan\\|Note]]";
        let (renamed, count) =
            forward(body, "home.md", "plan.md", "next.md", &before, &after).unwrap();
        assert_eq!(count, 2);
        assert_eq!(renamed, body.replace("plan", "next"));
        assert_eq!(
            inverse_budgeted(body, &renamed, &renamed)
                .unwrap()
                .as_deref(),
            Some(body)
        );
    }

    #[test]
    fn rename_keeps_table_labels_and_nested_link_text() {
        let (before, after) = renamed(&["plan.md", "home.md"], "plan.md", "next.md");
        let body = "| [[plan\\|Heading]] |\n| --- |\n| [[plan\\|Title]] |\n\n[see [1]](plan.md)\n\n- a\n  - b\n    - [[plan]]";
        let (renamed, count) =
            forward(body, "home.md", "plan.md", "next.md", &before, &after).unwrap();
        assert_eq!(count, 4);
        assert_eq!(renamed, body.replace("plan", "next"));
        assert_eq!(
            inverse_budgeted(body, &renamed, &renamed)
                .unwrap()
                .as_deref(),
            Some(body)
        );
    }

    #[test]
    fn forward_keeps_each_markdown_destination_spelling() {
        let paths = ["My Plan.md", "home.md", "notes/sub.md"];
        let (before, after) = renamed(&paths, "My Plan.md", "docs/My Roadmap.md");
        let home =
            "[a](My%20Plan.md) [b](<My Plan.md>) [c](./My%20Plan.md#part) [d](<My Plan.md> \"T\")";
        assert_eq!(
            forward(
                home,
                "home.md",
                "My Plan.md",
                "docs/My Roadmap.md",
                &before,
                &after
            )
            .unwrap(),
            (
                "[a](docs/My%20Roadmap.md) [b](<docs/My Roadmap.md>) \
                 [c](./docs/My%20Roadmap.md#part) [d](<docs/My Roadmap.md> \"T\")"
                    .to_owned(),
                4
            )
        );
        let sub = "[a](../My%20Plan.md)";
        assert_eq!(
            forward(
                sub,
                "notes/sub.md",
                "My Plan.md",
                "docs/My Roadmap.md",
                &before,
                &after
            )
            .unwrap(),
            ("[a](../docs/My%20Roadmap.md)".to_owned(), 1)
        );
        // A bare destination gains percent escapes when the new name needs them.
        let (before, after) = renamed(&["plan.md", "home.md"], "plan.md", "My (Plan) #2.md");
        assert_eq!(
            forward(
                "[a](plan.md)",
                "home.md",
                "plan.md",
                "My (Plan) #2.md",
                &before,
                &after
            )
            .unwrap(),
            ("[a](My%20%28Plan%29%20%232.md)".to_owned(), 1)
        );
    }

    #[test]
    fn inverse_restores_a_rewritten_markdown_link_only() {
        let before = "[a](My%20Plan.md) tail";
        let after = "[a](My%20Roadmap.md) tail";
        let head = "typed [a](My%20Roadmap.md) tail [b](My%20Roadmap.md)";
        assert_eq!(
            inverse_budgeted(before, after, head).unwrap().unwrap(),
            "typed [a](My%20Plan.md) tail [b](My%20Roadmap.md)"
        );
    }
}
