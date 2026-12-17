// One-off microphone permission check for the voice sidecar: /voice-tcc-probe
// opens `voiced --measure 3 --summary` as a child of this session over
// $.process.open (the path the converse mod uses) and reports what it read.
// All-zero frames mean macOS gave this process tree silence instead of the mic.
import type { Register } from "claude-code";

const VOICED = "/Users/joshmu/dotfiles/scripts/voice/voiced.ts";

export const register: Register = (on) => {
  on("session.start", async ($, e, next) => {
    await $.command.register({
      name: "voice-tcc-probe",
      description: "Read 3 s of mic loudness through a child process and report it",
    });
    return next(e);
  });

  on("command.run", { command: "voice-tcc-probe" }, async ($) => {
    const env = await $.process.hookEnv();
    const { token } = await $.process.open({
      argv: ["/opt/homebrew/bin/bun", VOICED, "--measure", "3", "--summary"],
      env,
    });
    let out = "";
    let err = "";
    let code: number | null = null;
    for (;;) {
      const piece = await $.process.read({ token });
      if ("exit" in piece) {
        code = piece.exit.code;
        break;
      }
      if ("text" in piece) {
        if (piece.stream === "stdout") out += piece.text;
        else err += piece.text;
      }
    }
    const verdict =
      code === 0
        ? "mic OK"
        : code === 3
          ? "mic gives only zeros (permission denied?)"
          : `failed (exit ${code})`;
    return {
      text: `voice-tcc-probe via $.process.open: ${verdict}\n${out.trim()}\n${err.trim()}`.trim(),
    };
  });
};
