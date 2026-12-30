pub struct FoldedText {
    pub text: String,
    // For each byte of `text`, the byte span in the original of the character it came from.
    pub spans: Vec<(usize, usize)>,
}

// The one rule for hiding a private text in any letter case, equal to the core's (qa/letter-case.ts): change both
// together with the rows both must pass, qaren-core/test/fixtures/letter-case.json.
// Lower case comes first, because the capital "ẞ" becomes "ss" only by way of "ß". Turkish writes a capital "i" with its
// dot, which lower case leaves behind as a mark of its own: that mark belongs to the "i" before it, so a match that ends
// on the "i" also covers the mark.
pub fn fold_case(original: &str) -> FoldedText {
    let mut text = String::with_capacity(original.len());
    let mut spans: Vec<(usize, usize)> = Vec::with_capacity(original.len());
    for (start, c) in original.char_indices() {
        let end = start + c.len_utf8();
        for form in c
            .to_lowercase()
            .flat_map(char::to_uppercase)
            .flat_map(char::to_lowercase)
        {
            match spans.last_mut() {
                Some(last) if form == '\u{307}' && text.ends_with('i') => last.1 = end,
                _ => {
                    text.push(form);
                    spans.extend(std::iter::repeat_n((start, end), form.len_utf8()));
                }
            }
        }
    }
    FoldedText { text, spans }
}
