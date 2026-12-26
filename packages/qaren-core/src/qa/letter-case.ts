export interface FoldedText {
  text: string;
  // For each UTF-16 unit of `text`, where the character it came from starts and ends in the original.
  starts: number[];
  ends: number[];
}

// The one rule for hiding a private text in any letter case. letter_case.rs in qaren-cli is its twin for the CLI's logs,
// and test/fixtures/letter-case.json holds the rows both must pass: change the three together.
// Lower case comes first, because the capital "ẞ" becomes "ss" only by way of "ß". One character at a time, so no "Σ" is
// folded by its place in a word. Turkish writes a capital "i" with its dot, which lower case leaves behind as a mark of
// its own: that mark belongs to the "i" before it, so a match that ends on the "i" also covers the mark.
export function foldCase(original: string): FoldedText {
  const folded: FoldedText = { text: '', starts: [], ends: [] };
  let at = 0;
  for (const char of original) {
    const end = at + char.length;
    for (const form of char.toLowerCase().toUpperCase().toLowerCase()) {
      if (form === '\u0307' && folded.text.endsWith('i')) {
        folded.ends[folded.ends.length - 1] = end;
        continue;
      }
      folded.text += form;
      for (let unit = 0; unit < form.length; unit++) {
        folded.starts.push(at);
        folded.ends.push(end);
      }
    }
    at = end;
  }
  return folded;
}
