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
    // Whether the character continues a word, and whether something invisible stands before it.
    words: Vec<bool>,
    gaps: Vec<bool>,
}

// Unicode's Default_Ignorable_Code_Point: characters no font draws, such as a zero-width space or a soft hyphen.
pub fn is_invisible(c: char) -> bool {
    matches!(c,
        '\u{ad}' | '\u{34f}' | '\u{61c}' | '\u{115f}'..='\u{1160}' | '\u{17b4}'..='\u{17b5}'
        | '\u{180b}'..='\u{180f}' | '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}'
        | '\u{2060}'..='\u{206f}' | '\u{3164}' | '\u{fe00}'..='\u{fe0f}' | '\u{feff}' | '\u{ffa0}'
        | '\u{fff0}'..='\u{fff8}' | '\u{1bca0}'..='\u{1bca3}' | '\u{1d173}'..='\u{1d17a}'
        | '\u{e0000}'..='\u{e0fff}')
}

impl Folded {
    // Whether the word at the character before this index goes on at it.
    fn goes_on(&self, i: usize) -> bool {
        i > 0 && i < self.chars.len() && self.words[i - 1] && self.words[i] && !self.gaps[i]
    }
}

const SOFT_HYPHEN: char = '\u{ad}';

fn typed(c: char) -> char {
    match c {
        '\u{60}'
        | '\u{b4}'
        | '\u{2b9}'
        | '\u{2bb}'..='\u{2bd}'
        | '\u{2018}'
        | '\u{2019}'
        | '\u{201b}'
        | '\u{2032}'
        | '\u{a78b}'..='\u{a78c}' => '\'',
        '\u{201c}'..='\u{201f}' | '\u{2033}' => '"',
        '\u{2010}'..='\u{2015}' | '\u{2043}' | '\u{2212}' => '-',
        c => c,
    }
}

// One spelling for the ways an app draws a character: compatibility forms such as full-width letters, and the
// typographic apostrophes, quotes and hyphens. NFKC turns a lone accent into a space and a mark, so those that stand
// for an apostrophe go first. listed-private.ts holds the same sets.
fn plain(text: &str) -> String {
    text.chars().map(typed).nfkc().map(typed).collect()
}

// Lower case first: the capital "ẞ" becomes "ss" only by way of "ß". Turkish writes a capital "i" with its dot, which
// lower case leaves behind as a mark of its own. Composed again, since "ΐ" has no capital of its own.
fn caseless(text: &str) -> String {
    let mut folded = String::new();
    for c in text
        .chars()
        .flat_map(char::to_lowercase)
        .flat_map(char::to_uppercase)
        .flat_map(char::to_lowercase)
    {
        if c != '\u{307}' || !folded.ends_with('i') {
            folded.push(c);
        }
    }
    folded.nfc().collect()
}

struct Unit {
    text: String,
    span: (usize, usize),
    gap: bool,
}

// Whether the two are parts of one Hangul syllable. A half-width letter joins only another one, and a full-width one
// joins none: "ㄳ" after a name is drawn beside it, although Unicode would compose it into the last syllable.
fn composes(first: &str, next: &str) -> bool {
    let half_width = |text: &str| text.starts_with(|c| matches!(c, '\u{ffa1}'..='\u{ffdc}'));
    (next.starts_with(|c| matches!(c, '\u{1160}'..='\u{11ff}'))
        || half_width(first) && half_width(next))
        && plain(&format!("{first}{next}")) != plain(first) + &plain(next)
}

// The visible units Unicode composes: a letter with its marks, or a Hangul syllable written as its parts. Half-width
// kana carry their voicing in a character of its own.
fn units(text: &str) -> Vec<Unit> {
    let mut chars: Vec<(usize, char)> = Vec::new();
    let mut parted = std::collections::HashSet::new();
    for (at, c) in text.char_indices() {
        if !is_invisible(c) {
            chars.push((at, c));
        } else if c != SOFT_HYPHEN {
            // A soft hyphen only says where one word may break.
            parted.insert(chars.len());
        }
    }
    let mut found: Vec<Unit> = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        let first = i;
        i += 1;
        while chars
            .get(i)
            .is_some_and(|&(_, c)| is_combining_mark(c) || matches!(c, '\u{ff9e}' | '\u{ff9f}'))
        {
            i += 1;
        }
        let (last, c) = chars[i - 1];
        let text: String = chars[first..i].iter().map(|&(_, c)| c).collect();
        let end = last + c.len_utf8();
        if let Some(unit) = found.last_mut().filter(|unit| composes(&unit.text, &text)) {
            unit.text.push_str(&text);
            unit.span.1 = end;
            continue;
        }
        found.push(Unit {
            text,
            span: (chars[first].0, end),
            gap: parted.contains(&first),
        });
    }
    found
}

fn fold(text: &str) -> Folded {
    let mut folded = Folded {
        chars: Vec::new(),
        spans: Vec::new(),
        words: Vec::new(),
        gaps: Vec::new(),
    };
    for Unit {
        text,
        span,
        mut gap,
    } in units(text)
    {
        let space = text.chars().all(char::is_whitespace);
        if space && folded.chars.last() == Some(&' ') {
            folded.spans.last_mut().unwrap().1 = span.1;
            continue;
        }
        let mut push = |c: char, word: bool| {
            folded.chars.push(c);
            folded.spans.push(span);
            folded.words.push(word);
            folded.gaps.push(std::mem::take(&mut gap));
        };
        if space {
            push(' ', false);
            continue;
        }
        // The drawn character decides: the sign in "Tim™" ends the word although its letters are T and M.
        let word = text.chars().next().is_some_and(is_word);
        for c in caseless(&plain(&text)).chars() {
            push(c, word && c != '\'');
        }
    }
    folded
}

fn is_word(c: char) -> bool {
    c.is_alphanumeric() || is_combining_mark(c) || c == '_'
}

fn is_whole_word(entry: &str) -> bool {
    let letters: Vec<char> = plain(entry)
        .chars()
        .filter(|c| c.is_alphanumeric())
        .collect();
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
    let mut found = Vec::new();
    for entry in listed {
        let seen: String = entry.chars().filter(|&c| !is_invisible(c)).collect();
        let entry = seen.trim();
        let Folded {
            chars: needle,
            words,
            ..
        } = fold(entry);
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
                if words[0] && hay.goes_on(from) {
                    continue;
                }
                if words[needle.len() - 1] && hay.goes_on(to) {
                    if hay.chars[to] != 's' || hay.goes_on(to + 1) {
                        continue;
                    }
                    to += 1;
                }
            }
            found.push((hay.spans[from].0, hay.spans[to - 1].1));
        }
    }
    found
}

// Where the text's end breaks off a listed text at one of its spaces, so that the rest may follow on the next line.
// First words of up to four letters count only at the start of a word, or "Al Moore" would hide the end of "critical".
pub fn open_start(text: &str, listed: &[String]) -> Option<usize> {
    let hay = fold(text);
    let end = hay.chars.len() - usize::from(hay.chars.last() == Some(&' '));
    let opens = |entry: &String| {
        let seen: String = entry.chars().filter(|&c| !is_invisible(c)).collect();
        let needle = fold(seen.trim());
        let starts = |at: &usize| {
            let words = &needle.chars[..*at];
            needle.chars[*at] == ' '
                && hay.chars[..end].ends_with(words)
                && !(hay.goes_on(end - at) && is_whole_word(&String::from_iter(words)))
        };
        // Never zero characters: a text that starts with a lone accent folds to a space first, which opens nothing.
        let last = (1..needle.chars.len()).rev().find(starts)?;
        Some(hay.spans[end - last].0)
    };
    listed.iter().filter_map(opens).min()
}

pub fn mask(text: &str, listed: &[String]) -> String {
    mask_spans(text, listed_spans(text, listed))
}

// Spans that overlap share one mask, so no part of either stays readable.
pub fn mask_spans(text: &str, mut spans: Vec<(usize, usize)>) -> String {
    spans.sort_unstable();
    let mut out = String::with_capacity(text.len());
    let mut at = 0;
    let mut spans = spans.into_iter().peekable();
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
