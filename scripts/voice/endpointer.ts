// Energy endpointer: a line-for-line port of the Mosaico hub's
// components/app_shell/hub_endpoint.c (hub_ep_init / hub_ep_feed / hub_ep_span /
// hub_ep_result_name). One feed per 40 ms chunk of 16 kHz s16 mono audio, given
// that chunk's RMS. endpointer.test.ts builds the C file and checks this port
// against it tuple for tuple, so keep the arithmetic identical (uint32, integer
// division, the same order of updates).

export const CHUNK_MS = 40;
/** Voiced time that ends a pause (blip rejection). */
export const RESUME_MS = 80;
/** judged_peak starts this long after the warm-up (the codec-open burst decays through ~280 ms). */
export const SETTLE_MS = 160;

export type EpResult = "more" | "end" | "none" | "max";

export interface EpConfig {
  /** Never judged after mic open; the floor seeds from its minimum. */
  warmupMs: number;
  /** Consecutive voiced time that starts speech. */
  onsetMs: number;
  /** Voiced time a turn needs, else it resets and keeps listening. */
  minVoicedMs: number;
  /** Quiet after speech that ends the turn. */
  hangMs: number;
  /** No onset by then (from mic open): none. */
  noSpeechMs: number;
  /** Turn cap, counted from the onset: max. */
  maxMs: number;
  /** The utterance window starts this long before the onset. */
  prefixMs: number;
  /** The utterance window keeps this much after the last voiced chunk. */
  keepTailMs: number;
  /** Onset / release thresholds over the floor, x10 (32 = +10 dB, 20 = +6 dB). */
  onX10: number;
  offX10: number;
  /** Absolute minimum thresholds. */
  absOn: number;
  absOff: number;
  /** The floor rises 1/2^n of the gap per unvoiced chunk. */
  riseShift: number;
}

/** hub_ep_defaults (the device values; the Mac values come from measured traces). */
export const DEVICE_DEFAULTS: Readonly<EpConfig> = Object.freeze({
  warmupMs: 160,
  onsetMs: 120,
  minVoicedMs: 280,
  hangMs: 1000,
  noSpeechMs: 15000,
  maxMs: 15000,
  prefixMs: 300,
  keepTailMs: 200,
  onX10: 32,
  offX10: 20,
  absOn: 600,
  absOff: 120,
  riseShift: 5,
});

const U32_MAX = 0xffffffff;
const u32 = (n: number) => n >>> 0;

export class Endpointer {
  readonly cfg: Readonly<EpConfig>;
  tMs = 0;
  floor = U32_MAX;
  thrOn = 0;
  thrOff = 0;
  peak = 0;
  warmPeak = 0;
  judgedPeak = 0;
  runMs = 0;
  voicedMs = 0;
  quietMs = 0;
  resumeMs = 0;
  onsetAt = -1;
  lastVoicedEnd = -1;
  speaking = false;
  onset = false;
  result: EpResult = "more";

  constructor(cfg: Readonly<EpConfig> = DEVICE_DEFAULTS) {
    this.cfg = cfg;
  }

  /** Back to "no speech yet" with the same clock: a blip never extends the no-speech window. */
  private resetOnset(): void {
    this.onset = false;
    this.speaking = false;
    this.onsetAt = -1;
    this.lastVoicedEnd = -1;
    this.runMs = this.voicedMs = this.quietMs = this.resumeMs = 0;
  }

  /** One call per 40 ms chunk. Once a result other than "more" is returned it sticks. */
  feed(rmsIn: number): EpResult {
    if (this.result !== "more") return this.result;
    const rms = u32(rmsIn);
    const c = this.cfg;
    this.tMs += CHUNK_MS;
    if (rms > this.peak) this.peak = rms;
    if (this.tMs <= c.warmupMs) {
      if (rms > this.warmPeak) this.warmPeak = rms;
      if (rms < this.floor) this.floor = rms;
    } else {
      if (this.floor === U32_MAX) this.floor = rms; // no warm-up configured
      this.thrOn = Math.max(u32(Math.floor(u32(this.floor * c.onX10) / 10)), c.absOn);
      this.thrOff = Math.max(u32(Math.floor(u32(this.floor * c.offX10) / 10)), c.absOff);
      // Hysteresis: a run starts above `on` and holds above `off`.
      const voiced = this.speaking ? rms >= this.thrOff : rms > this.thrOn;
      this.speaking = voiced;
      if (rms < this.floor) {
        this.floor = rms;
      } else if (!voiced) {
        this.floor = u32(this.floor + ((rms - this.floor) >>> c.riseShift));
      }
      if (!this.onset) {
        if (this.tMs > c.warmupMs + SETTLE_MS && rms > this.judgedPeak) this.judgedPeak = rms;
        this.runMs = voiced ? this.runMs + CHUNK_MS : 0;
        if (this.runMs >= c.onsetMs) {
          this.onset = true;
          this.onsetAt = this.tMs - this.runMs;
          this.voicedMs = this.runMs;
          this.quietMs = 0;
          this.lastVoicedEnd = this.tMs;
        } else if (this.tMs >= c.noSpeechMs) {
          this.result = "none";
          return this.result;
        }
      } else if (voiced && (this.quietMs === 0 || this.resumeMs + CHUNK_MS >= RESUME_MS)) {
        // Speech goes on, or resumes after a pause (two voiced chunks in a row).
        this.voicedMs += this.resumeMs + CHUNK_MS;
        this.resumeMs = 0;
        this.quietMs = 0;
        this.lastVoicedEnd = this.tMs;
      } else {
        this.resumeMs = voiced ? this.resumeMs + CHUNK_MS : 0;
        this.quietMs += CHUNK_MS;
        if (this.quietMs >= c.hangMs) {
          if (this.voicedMs >= c.minVoicedMs) {
            this.result = "end";
            return this.result;
          }
          this.resetOnset();
          if (this.tMs >= c.noSpeechMs) {
            this.result = "none";
            return this.result;
          }
        }
      }
    }
    // The cap counts from the onset, so a late start still gets a whole turn.
    if (this.onset && this.tMs >= this.onsetAt + c.maxMs) this.result = "max";
    return this.result;
  }

  /** The window to transcribe, ms from mic open: [onset - prefix, last voiced + tail] on end;
   * [onset - prefix, t] on max or a manual stop; [0, t] when there was no onset. */
  span(): { start: number; stop: number } {
    const c = this.cfg;
    if (this.onsetAt < 0) return { start: 0, stop: this.tMs };
    const start = this.onsetAt > c.prefixMs ? this.onsetAt - c.prefixMs : 0;
    let stop = this.tMs;
    if (this.result === "end" && this.lastVoicedEnd >= 0) {
      const tail = this.lastVoicedEnd + c.keepTailMs;
      if (tail < stop) stop = tail;
    }
    return { start, stop };
  }
}

/** The four results by their C index (hub_ep_result_name). */
export const RESULT_NAMES: readonly EpResult[] = ["more", "end", "none", "max"];

const KEYS: Record<string, keyof EpConfig> = {
  warmup_ms: "warmupMs",
  onset_ms: "onsetMs",
  min_voiced_ms: "minVoicedMs",
  hang_ms: "hangMs",
  no_speech_ms: "noSpeechMs",
  max_ms: "maxMs",
  prefix_ms: "prefixMs",
  keep_tail_ms: "keepTailMs",
  on_x10: "onX10",
  off_x10: "offX10",
  abs_on: "absOn",
  abs_off: "absOff",
  rise_shift: "riseShift",
};

/** Parses `abs_on=400,hang_ms=1000` (the C field names) over a base config. */
export function parseEpOverrides(spec: string | undefined, base: Readonly<EpConfig>): EpConfig {
  const cfg: EpConfig = { ...base };
  if (!spec) return cfg;
  for (const part of spec
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)) {
    const [k, v] = part.split("=");
    const key = KEYS[k ?? ""];
    const n = Number(v);
    if (!key || !Number.isInteger(n) || n < 0) throw new Error(`bad endpointer override "${part}"`);
    cfg[key] = n;
  }
  return cfg;
}

/** The config as C field names (for `ready` and README tables). */
export function epToSnake(cfg: Readonly<EpConfig>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [snake, key] of Object.entries(KEYS)) out[snake] = cfg[key];
  return out;
}
