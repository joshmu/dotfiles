// .rms traces (the Mosaico K0 format): one 40 ms RMS integer per line, after
// `#` header lines:
//   # expect: end@<ms> | end@<a>..<b> | none
//   # source: <free text>
//   # speech: <a>..<b>     hand or auto label of the speech, ms from mic open
//   # xfail: <why>         a known miss: reported, not failed
//   # pad: <n>             floor chunks appended so a timeout can be reached
// judgeTrace() is the C host test's device_traces() check, for any config.
import { CHUNK_MS, Endpointer, type EpConfig, type EpResult } from "./endpointer";

export interface Trace {
  expect: { kind: "none" } | { kind: "end"; lo: number; hi: number } | null;
  speech: { start: number; stop: number } | null;
  xfail: string | null;
  headers: string[];
  rms: number[];
}

export function parseExpect(s: string): Trace["expect"] {
  const t = s.trim();
  if (t.startsWith("none")) return { kind: "none" };
  let m = /^end@(\d+)\.\.(\d+)/.exec(t);
  if (m) return { kind: "end", lo: Number(m[1]), hi: Number(m[2]) };
  m = /^end@(\d+)/.exec(t);
  if (m) return { kind: "end", lo: Number(m[1]) - CHUNK_MS, hi: Number(m[1]) + CHUNK_MS };
  return null;
}

export function parseTrace(text: string): Trace {
  const tr: Trace = { expect: null, speech: null, xfail: null, headers: [], rms: [] };
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("#")) {
      tr.headers.push(line);
      const ex = /expect:\s*(.*)$/.exec(line);
      if (ex) tr.expect = parseExpect(ex[1] ?? "");
      const sp = /speech:\s*(\d+)\.\.(\d+)/.exec(line);
      if (sp) tr.speech = { start: Number(sp[1]), stop: Number(sp[2]) };
      const xf = /xfail:\s*(.*)$/.exec(line);
      if (xf) tr.xfail = xf[1] ?? "";
      continue;
    }
    tr.rms.push(Number.parseInt(line, 10) >>> 0);
  }
  return tr;
}

export function formatTrace(headers: Record<string, string | undefined>, rms: number[]): string {
  const lines = Object.entries(headers)
    .filter(([, v]) => v !== undefined && v !== "")
    .map(([k, v]) => `# ${k}: ${v}`);
  return [...lines, ...rms.map((v) => String(Math.trunc(v)))].join("\n") + "\n";
}

export interface Judged {
  ok: boolean;
  why: string;
  xfail: boolean;
  result: EpResult;
  tMs: number;
  anyOnset: boolean;
  span: { start: number; stop: number };
}

/** Replays a trace as the C host test does: a no-speech trace longer than the
 * window listens again on the rest, so every chunk is judged. */
export function judgeTrace(tr: Trace, cfg: Readonly<EpConfig>): Judged {
  let ep = new Endpointer(cfg);
  let r: EpResult = "more";
  let anyOnset = false;
  for (const v of tr.rms) {
    if (r === "none" && tr.expect?.kind === "none") {
      ep = new Endpointer(cfg);
      r = "more";
    }
    if (r === "more") {
      r = ep.feed(v);
      anyOnset ||= ep.onset;
    }
  }
  const span = ep.span();
  const base = { xfail: tr.xfail !== null, result: r, tMs: ep.tMs, anyOnset, span };
  if (!tr.expect) return { ...base, ok: false, why: "no # expect: header" };
  if (tr.expect.kind === "none") {
    const ok = !anyOnset && (r === "none" || r === "more");
    return { ...base, ok, why: ok ? "" : `${r} at ${ep.tMs}, onset seen, want none` };
  }
  const { lo, hi } = tr.expect;
  if (r !== "end" || ep.tMs < lo || ep.tMs > hi) {
    return { ...base, ok: false, why: `${r} at ${ep.tMs}, want end in [${lo}, ${hi}]` };
  }
  const s = tr.speech;
  if (!s || span.start > s.start || span.stop < s.stop) {
    return {
      ...base,
      ok: false,
      why: `upload [${span.start}, ${span.stop}] must cover the speech [${s?.start ?? "?"}, ${s?.stop ?? "?"}]`,
    };
  }
  return { ...base, ok: true, why: "" };
}
