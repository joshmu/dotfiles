// What a reply sounds like: pure text helpers with no side effects. speakable() is what voiced
// says for a reply; foldAscii() is the same folding with a cap, for short screens.
export const SPEECH_CAP = 600;

const FOLD: Record<string, string> = {
  "‘": "'",
  "’": "'",
  "‚": "'",
  "‛": "'",
  "′": "'",
  "´": "'",
  "“": '"',
  "”": '"',
  "„": '"',
  "‟": '"',
  "″": '"',
  "«": '"',
  "»": '"',
  "‐": "-",
  "‑": "-",
  "‒": "-",
  "–": "-",
  "—": "-",
  "―": "-",
  "−": "-",
  "…": "...",
  "•": "*",
  "·": "*",
  "×": "x",
  "°": " deg",
  ß: "ss",
  Æ: "AE",
  æ: "ae",
  Œ: "OE",
  œ: "oe",
  Ø: "O",
  ø: "o",
  Ł: "L",
  ł: "l",
  Ð: "D",
  ð: "d",
  Þ: "Th",
  þ: "th",
};

/** Printable ASCII only: typographic punctuation and accents folded, other characters dropped. */
export function foldAscii(text: string, cap: number): string {
  const out = foldText(text);
  if (out.length <= cap) return out;
  return out.slice(0, cap - 3).trimEnd() + "...";
}

/** foldAscii without the cap. */
function foldText(text: string): string {
  let out = "";
  for (const ch of text.normalize("NFKD")) {
    const code = ch.codePointAt(0)!;
    if (code >= 0x20 && code <= 0x7e) out += ch;
    else if (/\s/.test(ch)) out += " ";
    else if (FOLD[ch]) out += FOLD[ch];
    // combining marks (from NFKD) and everything else are dropped
  }
  return out.replace(/\s+/g, " ").trim();
}

/** What the speaker says for a reply: markdown marks, code and bullets removed, URLs read as
 * "link", typography folded, then cut at the last sentence end at or before SPEECH_CAP (else the
 * last word boundary). Never appends "...". The screen shows foldAscii(reply, REPLY_CAP). */
export function speakable(reply: string): string {
  let t = reply
    .replace(/```[\s\S]*?(```|$)/g, " ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\bhttps?:\/\/\S+/gi, "link")
    .replace(/^[ \t]*(?:[-*+\u2022]|\d+[.)])[ \t]+/gm, "");
  t = foldText(t)
    .replace(/[*_#>~]+/g, " ")
    .replace(/\s+([.,;:?!])/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  if (t.length <= SPEECH_CAP) return t;
  const head = t.slice(0, SPEECH_CAP + 1);
  let cut = -1;
  for (let i = 0; i < SPEECH_CAP; i++)
    if (/[.?!]/.test(head[i]) && (i + 1 >= head.length || head[i + 1] === " ")) cut = i + 1;
  if (cut > 0) return t.slice(0, cut);
  const sp = head.lastIndexOf(" ");
  return (sp > 0 ? t.slice(0, sp) : t.slice(0, SPEECH_CAP)).trim();
}
