// Texts a project lists as private when its screens show them (`privateOnScreen` in .qaren/config.yaml), as QaReN's
// own logs and public plan title must hide them. The matching rule is the core's (qa/listed-private.ts); both read
// the same table of cases, qaren-core/test/fixtures/listed-private.json.
use unicode_normalization::char::is_combining_mark;
use unicode_normalization::UnicodeNormalization;

const WHOLE_WORD_LETTERS: usize = 4;

struct Folded {
    chars: Vec<char>,
    // For each folded character, the byte span it came from.
    spans: Vec<(usize, usize)>,
}

// The units NFC composes: a letter with its marks, or a Hangul syllable written as its parts.
fn units(text: &str) -> Vec<(usize, &str)> {
    let chars: Vec<(usize, char)> = text.char_indices().collect();
    let within = |i: usize, low: char, high: char| {
        chars
            .get(i)
            .is_some_and(|&(_, c)| (low..=high).contains(&c))
    };
    let mut found = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        let from = chars[i].0;
        let syllable = within(i, '\u{1100}', '\u{115f}') && within(i + 1, '\u{1160}', '\u{11a7}');
        i += 1;
        if syllable {
            i += 1 + usize::from(within(i + 1, '\u{11a8}', '\u{11ff}'));
        }
        while chars.get(i).is_some_and(|&(_, c)| is_combining_mark(c)) {
            i += 1;
        }
        let to = chars.get(i).map_or(text.len(), |&(at, _)| at);
        found.push((from, &text[from..to]));
    }
    found
}

fn fold(text: &str) -> Folded {
    let mut folded = Folded {
        chars: Vec::new(),
        spans: Vec::new(),
    };
    for (from, unit) in units(text) {
        let span = (from, from + unit.len());
        if unit.chars().all(char::is_whitespace) {
            if folded.chars.last() == Some(&' ') {
                folded.spans.last_mut().unwrap().1 = span.1;
            } else {
                folded.chars.push(' ');
                folded.spans.push(span);
            }
            continue;
        }
        for c in unit
            .nfc()
            .flat_map(char::to_uppercase)
            .flat_map(char::to_lowercase)
        {
            folded.chars.push(c);
            folded.spans.push(span);
        }
    }
    folded
}

fn is_word(c: char) -> bool {
    c.is_alphanumeric() || is_combining_mark(c) || c == '_'
}

fn is_whole_word(entry: &str) -> bool {
    let letters: Vec<char> = entry.nfc().filter(|c| c.is_alphanumeric()).collect();
    // A name in a script without letter case is often one or two characters and has no spaces around it.
    letters.len() <= WHOLE_WORD_LETTERS
        && !letters
            .iter()
            .any(|c| c.is_alphabetic() && !c.is_lowercase() && !c.is_uppercase())
}

// Up to four letters match as a whole word with an optional final "s"; longer texts match anywhere.
pub fn listed_spans(text: &str, listed: &[String]) -> Vec<(usize, usize)> {
    if listed.is_empty() || text.is_empty() {
        return Vec::new();
    }
    let hay = fold(text);
    let word = |i: usize| hay.chars.get(i).copied().is_some_and(is_word);
    let mut found = Vec::new();
    for entry in listed {
        let entry = entry.trim();
        let needle = fold(entry).chars;
        if needle.is_empty() {
            continue;
        }
        let whole = is_whole_word(entry);
        for from in 0..(hay.chars.len() + 1).saturating_sub(needle.len()) {
            let mut to = from + needle.len();
            if hay.chars[from..to] != needle[..] {
                continue;
            }
            if whole {
                if is_word(needle[0]) && from > 0 && word(from - 1) {
                    continue;
                }
                if is_word(needle[needle.len() - 1]) && word(to) {
                    if hay.chars[to] != 's' || word(to + 1) {
                        continue;
                    }
                    to += 1;
                }
            }
            found.push((hay.spans[from].0, hay.spans[to - 1].1));
        }
    }
    found.sort_unstable();
    found
}

pub fn mask(text: &str, listed: &[String]) -> String {
    let mut out = String::with_capacity(text.len());
    let mut at = 0;
    let mut spans = listed_spans(text, listed).into_iter().peekable();
    while let Some((from, mut to)) = spans.next() {
        while let Some((_, end)) = spans.next_if(|&(next, _)| next < to) {
            to = to.max(end);
        }
        out.push_str(&text[at..from]);
        out.push_str("[REDACTED_INPUT]");
        at = to;
    }
    out.push_str(&text[at..]);
    out
}

#[cfg(test)]
mod tests {
    use super::mask;

    #[derive(serde::Deserialize)]
    struct Case {
        listed: Vec<String>,
        text: String,
        masked: String,
    }

    // AI-799: a listed name is hidden in logs exactly where the screen reader finds it, and nowhere else.
    #[test]
    fn the_shared_table_of_listed_texts_masks_as_the_core_does() {
        let cases: Vec<Case> = serde_json::from_str(include_str!(
            "../../qaren-core/test/fixtures/listed-private.json"
        ))
        .unwrap();
        assert!(!cases.is_empty());
        for case in cases {
            assert_eq!(
                mask(&case.text, &case.listed),
                case.masked.replace("•••", "[REDACTED_INPUT]"),
                "{} / {:?}",
                case.text,
                case.listed
            );
        }
    }
}
