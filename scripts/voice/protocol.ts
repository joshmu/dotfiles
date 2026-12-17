// voiced's NDJSON protocol, version 1: one JSON object per line on stdin
// (commands) and stdout (events). Logs go to stderr, never stdout.

export const PROTOCOL_VERSION = 1;

export type State = "armed" | "hearing" | "transcribing" | "held" | "speaking";

export type Cmd =
  /** Arm a fresh endpointer (a no-op while speaking). `busy`: the session is
   * working, so silence never ends the mode and misses don't count. While
   * already armed it only updates `busy`. */
  | { cmd: "listen"; busy?: boolean }
  /** Keep reading the mic but judge nothing. */
  | { cmd: "hold"; why: string }
  /** speakable(text), stream TTS, play; then arm or stay held. Cancels an earlier speak.
   * `barge: false`: talking never cuts this one, headphones or not. */
  | { cmd: "speak"; id: string; text: string; after?: "listen" | "hold"; barge?: boolean }
  /** Keyed barge-in: cut the speech and arm. */
  | { cmd: "stop" }
  | { cmd: "quit" };

export type ExitReason =
  | "no_speech"
  | "misses"
  | "quit"
  | "busy"
  | "mic_silent"
  | "eof"
  | "input_end"
  | "error";

export type Ev =
  | {
      ev: "ready";
      v: number;
      pid: number;
      input: string;
      stt: string;
      tts: string;
      ep: Record<string, number>;
    }
  | { ev: "state"; s: State; why?: string }
  | { ev: "level"; rms: number; floor: number }
  | {
      ev: "utterance";
      text: string;
      words: number;
      ep: "end" | "max";
      ms: { speech: number; ep: number; stt: number };
      engine: string;
    }
  | { ev: "partial"; text: string }
  | { ev: "miss"; why: "empty" | "short" | "stt_error"; misses: number; counted: boolean }
  | { ev: "speaking"; id: string; text: string }
  | {
      ev: "spoken";
      id: string;
      cut: boolean;
      heard: string;
      ms: { first_sound: number; total: number };
    }
  | { ev: "error"; where: "capture" | "stt" | "tts" | "playback" | "config"; msg: string }
  | { ev: "exit"; reason: ExitReason; owner?: string };

export const encode = (o: Ev | Cmd): string => JSON.stringify(o) + "\n";

/** Re-cuts arbitrary pieces of a stream into whole lines. */
export class LineSplitter {
  private rest = "";
  push(piece: string): string[] {
    const s = this.rest + piece;
    const lines = s.split("\n");
    this.rest = lines.pop() ?? "";
    return lines.filter((l) => l.trim() !== "");
  }
}

export function parseCmd(line: string): Cmd {
  const o = JSON.parse(line) as Record<string, unknown>;
  switch (o.cmd) {
    case "listen":
      return { cmd: "listen", busy: o.busy === true };
    case "hold":
      return { cmd: "hold", why: typeof o.why === "string" ? o.why : "held" };
    case "speak":
      if (typeof o.text !== "string") throw new Error("speak needs text");
      return {
        cmd: "speak",
        id: typeof o.id === "string" ? o.id : "t",
        text: o.text,
        after: o.after === "hold" ? "hold" : "listen",
        barge: o.barge !== false,
      };
    case "stop":
      return { cmd: "stop" };
    case "quit":
      return { cmd: "quit" };
    default:
      throw new Error(`unknown cmd ${JSON.stringify(o.cmd)}`);
  }
}

/** Short replies that are whole turns, not misses (Consensus 8 with the allow list).
 * "stop" is here because it is the one spoken command (Q1). */
export const SHORT_OK = new Set(["yes", "no", "okay", "ok", "sure", "thanks", "go ahead", "stop"]);

/** Lowercase, punctuation stripped, spaces collapsed. */
export const normalise = (t: string) =>
  t
    .toLowerCase()
    .replace(/[^a-z0-9' ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

export const wordCount = (t: string) => (normalise(t) ? normalise(t).split(" ").length : 0);

/** What STT makes of a hum, a breath or a nod along: never an interruption. */
const FILLERS = new Set(
  "ah aha eh er erm hm hmm huh mhm mm mmm mmhmm oh ok okay right uh uhhuh um umm yeah yep yes yup".split(
    " ",
  ),
);

/** Words over a reply that cut it: two that aren't fillers, or a bare "stop" or "wait". */
export function isInterruption(text: string): boolean {
  const w = normalise(text).split(" ").filter(Boolean);
  return w.includes("stop") || w.includes("wait") || w.filter((x) => !FILLERS.has(x)).length >= 2;
}
