//! Whether text dohc joined from two sides holds both changes whole.

use crate::merge::{MAX_MERGE_LINES, align, hunks, touches};

/// Whether `joined` is exactly what `own` and `other` each changed in `base`,
/// and the two changed different words. They changed the same words when both
/// replace or remove a word, or add words at one place, unless each adds whole
/// lines or whole sentences there. Where words are written without spaces,
/// changes that touch count too. Texts too long to compare don't pass. Which
/// side is `own` makes no difference.
pub fn holds_both_changes(base: &str, own: &str, other: &str, joined: &str) -> bool {
    let lines = |text| str::lines(text).collect::<Vec<_>>();
    let [base, own, other] = [base, own, other].map(lines);
    let joined = tidy(words(&lines(joined)));
    [[&own, &other], [&other, &own]]
        .into_iter()
        .any(|[one, two]| both(&base, [one, two], false).is_some_and(|both| tidy(both) == joined))
}

/// The words of `base` with both sides' changes, the first side's before the
/// second's where both add at one place.
fn both<'a>(base: &[&'a str], sides: [&[&'a str]; 2], in_words: bool) -> Option<Vec<&'a str>> {
    if [base, sides[0], sides[1]]
        .iter()
        .any(|part| part.len() > MAX_MERGE_LINES)
    {
        return None;
    }
    let mut changes = Vec::new();
    for (side, text) in sides.into_iter().enumerate() {
        let pairs = align(base, text, &vec![false; base.len()]);
        changes.extend(
            hunks(base, text, &pairs)
                .into_iter()
                .map(|hunk| (side, hunk)),
        );
    }
    changes.sort_by_key(|(side, hunk)| (hunk.base_start, hunk.base_end, *side));
    let said = |part: &[&'a str]| if in_words { part.to_vec() } else { words(part) };
    let (mut written, mut at) = (Vec::new(), 0);
    let mut rest = changes.into_iter().peekable();
    while let Some(first) = rest.next() {
        let mut group = vec![first];
        while let Some(next) = rest.next_if(|(side, next)| {
            group.iter().any(|(other, hunk)| {
                let beside = hunk.base_end == next.base_start && unspaced_at(base, next.base_start);
                side != other && (touches(hunk, next) || in_words && beside)
            })
        }) {
            group.push(next);
        }
        let from = group.iter().map(|(_, hunk)| hunk.base_start).min()?;
        let to = group.iter().map(|(_, hunk)| hunk.base_end).max()?;
        let [one, two] = [0, 1].map(|side| {
            let (mut text, mut at) = (Vec::new(), from);
            for (_, hunk) in group.iter().filter(|(of, _)| *of == side) {
                text.extend_from_slice(&base[at..hunk.base_start]);
                text.extend_from_slice(hunk.replacement);
                at = hunk.base_end;
            }
            text.extend_from_slice(&base[at..to]);
            text
        });
        written.extend(said(&base[at..from]));
        at = to;
        if one == two || two == base[from..to] {
            written.extend(said(&one));
        } else if one == base[from..to] {
            written.extend(said(&two));
        } else if from == to && (!in_words || whole_sentences(&base[..from], &one, &two)) {
            written.extend(said(&[one, two].concat()));
        } else if in_words {
            return None;
        } else {
            let sides = [&words(&one)[..], &words(&two)];
            written.extend(both(&words(&base[from..to]), sides, true)?);
        }
    }
    written.extend(said(&base[at..]));
    Some(written)
}

/// The words of each line, with a line's end after it. A character is a word
/// where words are written without spaces, and a table's rule has one length.
fn words<'a>(lines: &[&'a str]) -> Vec<&'a str> {
    let mut words = Vec::new();
    for line in lines {
        for mut word in line.split_whitespace() {
            if word.len() > 3 && word.bytes().all(|byte| byte == b'-') {
                word = "---";
            }
            while let Some((at, letter)) = word.char_indices().find(|(_, letter)| unspaced(*letter))
            {
                let (before, rest) = word.split_at(at);
                let (letter, after) = rest.split_at(letter.len_utf8());
                words.extend((!before.is_empty()).then_some(before));
                words.push(letter);
                word = after;
            }
            words.extend((!word.is_empty()).then_some(word));
        }
        words.push("\n");
    }
    words
}

/// `words` with one mark for a new line, and another for a blank one.
fn tidy(words: Vec<&str>) -> Vec<&str> {
    let mut tidy: Vec<&str> = Vec::with_capacity(words.len());
    for word in words {
        match tidy.last_mut() {
            Some(last) if word == "\n" && last.starts_with('\n') => *last = "\n\n",
            _ => tidy.push(word),
        }
    }
    let end = tidy.iter().rposition(|word| !word.starts_with('\n'));
    tidy.truncate(end.map_or(0, |end| end + 1));
    tidy
}

/// Whether the script of `letter` puts no spaces between words: Thai, Lao,
/// Burmese, Khmer, Japanese and Chinese.
fn unspaced(letter: char) -> bool {
    matches!(u32::from(letter), 0xe00..=0xeff | 0x1000..=0x109f | 0x1780..=0x17ff
        | 0x3000..=0x30ff | 0x3400..=0x9fff | 0xf900..=0xfaff | 0xff00..=0xffef
        | 0x20000..=0x3ffff)
}

/// Whether no space may stand between the words before and after `at`.
fn unspaced_at(words: &[&str], at: usize) -> bool {
    at > 0
        && words[at - 1..]
            .iter()
            .take(2)
            .any(|word| word.starts_with(unspaced))
}

/// Whether both additions after `before` are whole sentences.
fn whole_sentences(before: &[&str], one: &[&str], two: &[&str]) -> bool {
    [before, one, two].iter().all(|words| {
        let last = words.last().unwrap_or(&"\n");
        let last = last.trim_end_matches(['"', '\'', ')', '*', '_', '\u{201d}', '\u{2019}']);
        last.ends_with([
            '\n', '.', '!', '?', '\u{2026}', '\u{3002}', '\u{ff01}', '\u{ff1f}',
        ])
    })
}

#[cfg(test)]
mod tests {
    use super::holds_both_changes;

    fn quiet(base: &str, own: &str, other: &str, joined: &str) -> bool {
        let quiet = holds_both_changes(base, own, other, joined);
        assert_eq!(
            quiet,
            holds_both_changes(base, other, own, joined),
            "{joined}"
        );
        quiet
    }

    #[test]
    fn changes_of_other_words_are_quiet() {
        for (base, own, other, joined) in [
            (
                "Meet at nine by the gate.",
                "Meet at ten by the gate.",
                "Meet at nine by the station.",
                "Meet at ten by the station.",
            ),
            (
                "Dinner is at seven.",
                "Dinner is at seven. Ana brings snacks.",
                "Dinner is at seven. Bo drives.",
                "Dinner is at seven. Bo drives. Ana brings snacks.",
            ),
            (
                "# Trip to Rome\n\nMay.",
                "# Trip to Lisbon\n\nMay.",
                "# Weekend in Rome\n\nMay.",
                "# Weekend in Lisbon\n\nMay.",
            ),
            (
                "- Milk\n- Rice\n",
                "- Milk\n- Rice\n- Eggs\n",
                "- Milk\n- Rice\n- Bread\n",
                "- Milk\n- Rice\n- Eggs\n- Bread\n",
            ),
            (
                "- [ ] Book flight\n- [ ] Pack",
                "- [x] Book flight\n- [ ] Pack",
                "- [ ] Book the early flight\n- [ ] Pack",
                "- [x] Book the early flight\n- [ ] Pack",
            ),
            (
                "# Plan\n\nOne.\n\nTwo.\n\nThree.",
                "# Plan\n\nOne.\n\nTwo, mine.\n\nThree.",
                "# Plan for May\n\nOne.\n\nTwo.\n\nThree, saved.",
                "# Plan for May\n\nOne.\n\nTwo, mine.\n\nThree, saved.",
            ),
            (
                "| Hotel | 120 |\n| --- | --- |\n| Train | 80 |",
                "| Hotel | 135 |\n| --- | --- |\n| Train | 80 |",
                "| Hotel | 120 |\n| --- | --- |\n| Train | 85 |",
                "| Hotel | 135 |\n| ----- | --- |\n| Train | 85  |",
            ),
            (
                "Bring a big suitcase.",
                "Bring a **big** suitcase.",
                "Bring a big bag.",
                "Bring a **big** bag.",
            ),
            (
                "\u{6211}\u{4eec}\u{4e5d}\u{70b9}\u{5728}\u{95e8}\u{53e3}\u{89c1}",
                "\u{6211}\u{4eec}\u{5341}\u{70b9}\u{5728}\u{95e8}\u{53e3}\u{89c1}",
                "\u{6211}\u{4eec}\u{4e5d}\u{70b9}\u{5728}\u{8f66}\u{7ad9}\u{89c1}",
                "\u{6211}\u{4eec}\u{5341}\u{70b9}\u{5728}\u{8f66}\u{7ad9}\u{89c1}",
            ),
        ] {
            assert!(quiet(base, own, other, joined), "{joined}");
        }
    }

    #[test]
    fn changes_of_the_same_words_and_text_nobody_wrote_ask() {
        for (base, own, other, joined) in [
            (
                "Bring a big suitcase.",
                "Bring a small bag.",
                "Bring a large backpack.",
                "Bring a small baglarge backpack.",
            ),
            (
                "Bring a big suitcase.",
                "Bring a small suitcase.",
                "Bring a large suitcase.",
                "Bring a small large suitcase.",
            ),
            (
                "- Buy milk",
                "- Buy oat milk",
                "- Buy two pints of milk",
                "- Buy oat two pints of milk",
            ),
            (
                "- Buy milk",
                "- Buy oat milk",
                "- Buy two pints of milk",
                "- Buy two pints of oat milk",
            ),
            (
                "| Hotel | 120 |",
                "| Hotel | 135 |",
                "| Hotel | 99 |",
                "| Hotel | 3599 |",
            ),
            ("# Rome", "## Rome", "### Rome", "## Rome"),
            ("- [ ] Pack", "- [x] Pack", "- [X] Pack", "- [x] Pack"),
            (
                "[Map](https://a.example)",
                "[Map](https://b.example)",
                "[Map](https://c.example)",
                "[Map](https://c.example)",
            ),
            (
                "One.\n\nTwo.",
                "One, mine.\n\nTwo.",
                "One.\n\nTwo, saved.",
                "One.\n\nTwo, saved.",
            ),
            (
                "One.\n\nTwo.",
                "One, mine.\n\nTwo.",
                "One.\n\nTwo, saved.",
                "One, mine.\nTwo, saved.",
            ),
            ("Pay.", "Pay now.", "Pay now.", "Pay now. now."),
            // Characters that touch, in a script without spaces.
            (
                "\u{6211}\u{4eec}\u{4e5d}\u{70b9}\u{89c1}",
                "\u{6211}\u{4eec}\u{5341}\u{70b9}\u{89c1}",
                "\u{6211}\u{4eec}\u{4e5d}\u{5206}\u{89c1}",
                "\u{6211}\u{4eec}\u{5341}\u{5206}\u{89c1}",
            ),
        ] {
            assert!(!quiet(base, own, other, joined), "{joined}");
        }
    }

    #[test]
    fn a_text_too_long_to_compare_asks() {
        let file = |first: &str, last: &str| format!("{first}\n{}{last}", "line\n".repeat(2_001));
        assert!(!quiet(
            &file("a", "z"),
            &file("b", "z"),
            &file("a", "y"),
            &file("b", "y")
        ));
    }
}
