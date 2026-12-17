#!/usr/bin/env bun
// Replays labelled .rms traces across abs_on / abs_off and picks the Mac
// thresholds: the values under which every room, typing and speaker-tail trace
// starts no turn and every speech trace ends on time with its speech inside the
// upload window. The other endpointer fields stay at the base config.
//
//   bun sweep.ts [<trace dir>] [--glob macbook-] [--json]
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { EpConfig } from "./endpointer";
import { MAC_DEFAULTS } from "./ep-config";
import { judgeTrace, parseTrace, type Trace } from "./traces";

export const ABS_ON = { from: 100, to: 1500, step: 20 };
export const ABS_OFF = { from: 60, to: 400, step: 20 };

export interface NamedTrace {
  name: string;
  trace: Trace;
}

export interface SweepRow {
  absOn: number;
  /** abs_off values under which every judged trace passes. */
  passingOff: number[];
  /** At the best abs_off for this abs_on (most traces pass): the traces that fail. */
  failing: string[];
}

export interface SweepResult {
  rows: SweepRow[];
  /** The pick, or null when no pair passes every trace. */
  pick: { absOn: number; absOff: number } | null;
  /** The contiguous passing abs_on range the pick sits in. */
  range: { lo: number; hi: number } | null;
  judged: string[];
  skipped: string[];
}

const steps = (r: { from: number; to: number; step: number }) => {
  const out: number[] = [];
  for (let v = r.from; v <= r.to; v += r.step) out.push(v);
  return out;
};

export function sweep(traces: NamedTrace[], base: Readonly<EpConfig> = MAC_DEFAULTS): SweepResult {
  const judged = traces.filter((t) => t.trace.expect && t.trace.xfail === null);
  const skipped = traces.filter((t) => !judged.includes(t)).map((t) => t.name);
  const rows: SweepRow[] = [];
  for (const absOn of steps(ABS_ON)) {
    const passingOff: number[] = [];
    let best: string[] | null = null;
    for (const absOff of steps(ABS_OFF)) {
      if (absOff >= absOn) break;
      const cfg = { ...base, absOn, absOff };
      const failing = judged.filter((t) => !judgeTrace(t.trace, cfg).ok).map((t) => t.name);
      if (!failing.length) passingOff.push(absOff);
      if (!best || failing.length < best.length) best = failing;
    }
    rows.push({ absOn, passingOff, failing: best ?? [] });
  }
  // The lowest contiguous run of passing abs_on; the pick is its middle (margin
  // on both sides: a phantom turn and a cut-off both cost a whole agent turn),
  // with the middle of that row's passing abs_off.
  let range: SweepResult["range"] = null;
  for (const row of rows) {
    if (row.passingOff.length) {
      if (!range) range = { lo: row.absOn, hi: row.absOn };
      else if (row.absOn === range.hi + ABS_ON.step) range.hi = row.absOn;
      else break;
    } else if (range) break;
  }
  let pick: SweepResult["pick"] = null;
  if (range) {
    const mid = range.lo + Math.round((range.hi - range.lo) / 2 / ABS_ON.step) * ABS_ON.step;
    const row = rows.find((r) => r.absOn === mid);
    const offs = row?.passingOff ?? [];
    pick = { absOn: mid, absOff: offs[Math.floor((offs.length - 1) / 2)] ?? 0 };
  }
  return { rows, pick, range, judged: judged.map((t) => t.name), skipped };
}

export function loadTraces(dir: string, prefix = ""): NamedTrace[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".rms") && f.startsWith(prefix))
    .sort()
    .map((name) => ({ name, trace: parseTrace(readFileSync(join(dir, name), "utf8")) }));
}

/** A markdown table: one row per abs_on step where the outcome changes. */
export function table(res: SweepResult): string {
  const lines = ["| abs_on | passing abs_off | failing at best abs_off |", "|---|---|---|"];
  let last = "";
  for (const r of res.rows) {
    const off = r.passingOff.length
      ? `${r.passingOff[0]}-${r.passingOff[r.passingOff.length - 1]}`
      : "none";
    const fail = r.failing.join(", ") || "-";
    const key = `${off}|${fail}`;
    if (key === last && r !== res.rows[res.rows.length - 1]) continue;
    last = key;
    lines.push(`| ${r.absOn} | ${off} | ${fail} |`);
  }
  return lines.join("\n");
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const json = args.includes("--json");
  const gi = args.indexOf("--glob");
  const prefix = gi >= 0 ? (args[gi + 1] ?? "") : "macbook-";
  const dir =
    args.find((a, i) => !a.startsWith("--") && args[i - 1] !== "--glob") ??
    join(import.meta.dir, "test/ep_traces");
  const res = sweep(loadTraces(dir, prefix));
  if (json) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    console.log(`traces judged: ${res.judged.join(", ") || "none"}`);
    if (res.skipped.length) console.log(`skipped (no expect or xfail): ${res.skipped.join(", ")}`);
    console.log(table(res));
    console.log(
      res.pick
        ? `pick: abs_on=${res.pick.absOn} abs_off=${res.pick.absOff} (passing abs_on ${res.range?.lo}-${res.range?.hi})`
        : "pick: none: no abs_on/abs_off pair passes every trace (see the failing column)",
    );
  }
  process.exit(res.pick ? 0 : 1);
}
