#!/usr/bin/env bun
// voiced: the hands-free voice loop's audio side (mic, endpointer, STT, TTS,
// playback). This first cut has the measuring mode only: `--measure <s>` prints
// the 40 ms RMS of the input as an .rms trace (numbers only, no audio kept),
// which is how the Mac thresholds are measured. The conversation loop (NDJSON
// on stdin/stdout) arrives next behind the same flags.
//
//   bun voiced.ts --measure 45 [--input mic[:<device>]|<file.wav>] [--clock real|fast] [--summary]
//
// Every flag is also an env var: VOICED_INPUT, VOICED_CLOCK, VOICED_EP.
import { CHUNK_MS, epToSnake, parseEpOverrides, type EpConfig } from "./endpointer";
import { MAC_DEFAULTS } from "./ep-config";
import { DEFAULT_DEVICE, openCapture, rms, SilenceProbe, type Clock } from "./capture";

export interface Options {
  input: string;
  clock: Clock;
  ep: EpConfig;
  measure: number | null;
  summary: boolean;
  owner: string;
}

export function parseArgs(argv: string[], env: Record<string, string | undefined>): Options {
  const flags = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? "";
    if (!a.startsWith("--")) throw new Error(`unexpected argument ${a}`);
    const [k, inline] = a.slice(2).split(/=(.*)/s);
    if (k === "summary" || k === "trace-text") {
      flags.set(k ?? "", "1");
    } else if (inline !== undefined) {
      flags.set(k ?? "", inline);
    } else {
      const v = argv[++i];
      if (v === undefined) throw new Error(`--${k} needs a value`);
      flags.set(k ?? "", v);
    }
  }
  const known = new Set([
    "input",
    "clock",
    "ep",
    "measure",
    "summary",
    "owner",
    "sink",
    "trace",
    "trace-text",
  ]);
  for (const k of flags.keys()) if (!known.has(k)) throw new Error(`unknown flag --${k}`);
  const clock = (flags.get("clock") ?? env.VOICED_CLOCK ?? "real") as Clock;
  if (clock !== "real" && clock !== "fast") throw new Error(`--clock must be real or fast`);
  const m = flags.get("measure");
  const measure = m === undefined ? null : Number(m);
  if (measure !== null && !(measure > 0)) throw new Error(`--measure needs seconds > 0`);
  return {
    input: flags.get("input") ?? env.VOICED_INPUT ?? `mic:${DEFAULT_DEVICE}`,
    clock,
    ep: parseEpOverrides(flags.get("ep") ?? env.VOICED_EP, MAC_DEFAULTS),
    measure,
    summary: flags.has("summary"),
    owner: flags.get("owner") ?? env.VOICED_OWNER ?? "unknown",
  };
}

export interface MeasureResult {
  chunks: number;
  rms: number[];
  micSilent: boolean;
  min: number;
  median: number;
  p95: number;
  max: number;
}

/** Reads `seconds` of input (or the whole file) and returns each chunk's RMS. */
export async function measure(
  input: string,
  seconds: number,
  clock: Clock,
): Promise<MeasureResult> {
  const cap = openCapture(input, clock);
  const probe = new SilenceProbe();
  const out: number[] = [];
  const want = Math.round((seconds * 1000) / CHUNK_MS);
  try {
    while (out.length < want) {
      const c = await cap.next();
      if (!c) break;
      out.push(rms(c));
      if (probe.feed(c) === true) break;
    }
  } finally {
    cap.close();
  }
  if (!out.length) {
    const err = (cap as { stderr?: string }).stderr?.trim();
    throw new Error(`no audio from ${cap.source}${err ? `: ${err}` : ""}`);
  }
  const sorted = [...out].sort((a, b) => a - b);
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0;
  return {
    chunks: out.length,
    rms: out,
    micSilent: probe.decided === true,
    min: sorted[0] ?? 0,
    median: at(0.5),
    p95: at(0.95),
    max: sorted[sorted.length - 1] ?? 0,
  };
}

async function main(): Promise<number> {
  let opts: Options;
  try {
    opts = parseArgs(process.argv.slice(2), process.env);
  } catch (e) {
    process.stdout.write(
      JSON.stringify({ ev: "error", where: "config", msg: String((e as Error).message) }) + "\n",
    );
    return 2;
  }
  if (opts.measure === null) {
    process.stdout.write(
      JSON.stringify({ ev: "error", where: "config", msg: "only --measure is built so far" }) +
        "\n",
    );
    return 2;
  }
  let r: MeasureResult;
  try {
    r = await measure(opts.input, opts.measure, opts.clock);
  } catch (e) {
    process.stderr.write(`voiced: ${(e as Error).message}\n`);
    process.stdout.write(
      JSON.stringify({ ev: "error", where: "capture", msg: (e as Error).message }) + "\n",
    );
    return 1;
  }
  const { rms: values, ...stats } = r;
  if (opts.summary) {
    process.stdout.write(
      JSON.stringify({ ev: "measure", input: opts.input, ...stats, ep: epToSnake(opts.ep) }) + "\n",
    );
  } else {
    process.stdout.write(
      `# source: voiced --measure ${opts.measure} ${opts.input} ${new Date().toISOString()}\n`,
    );
    process.stdout.write(values.join("\n") + "\n");
    process.stderr.write(`voiced: ${JSON.stringify(stats)}\n`);
  }
  if (r.micSilent) {
    process.stderr.write(
      "voiced: the first 2 s were exact zeros: microphone permission is probably denied for this terminal app\n",
    );
    return 3;
  }
  return 0;
}

if (import.meta.main) process.exit(await main());
