# voice

The audio side of a hands-free voice loop with an agent session: mic capture,
an energy endpointer, and (next) STT, TTS and playback behind an NDJSON
protocol. It knows nothing about the session it serves.

| File | What it is |
|---|---|
| `endpointer.ts` | Line-for-line port of the Mosaico hub's `hub_endpoint.c` (40 ms chunks, onset / hang / no-speech / cap) |
| `ep-config.ts` | The Mac config: the device timings, with `abs_on` / `abs_off` from the MacBook mic traces |
| `capture.ts` | ffmpeg avfoundation capture (16 kHz s16le mono, 1280-byte chunks), WAV input, `rms()`, the all-zero (permission denied) probe |
| `traces.ts` | The `.rms` trace format, the label check, auto labels, floor padding |
| `voiced.ts` | The sidecar. So far: `--measure <s>` prints an `.rms` trace of the input |
| `measure-session.ts` | The guided ~4 minute measuring run at the desk (numbers only, no audio kept) |
| `sweep.ts` | Replays the `macbook-*.rms` traces over `abs_on` 100-1500 and `abs_off` 60-400 and picks the thresholds |
| `test/ep_run.c` | The C endpointer as a test oracle (built with clang by `endpointer.test.ts`) |
| `test/tcc-probe-mod/` | A one-command mod that reads 3 s of mic loudness through `$.process.open` (the permission check for a session's child) |

## Test seams

- `--input mic[:<device>] | <file.wav>` (`VOICED_INPUT`): the default is `mic:MacBook Pro Microphone`, by name, because AirPods also list as an input.
- `--clock real | fast` (`VOICED_CLOCK`): `fast` reads a file as quickly as it is pulled.
- `--ep abs_on=..,hang_ms=..` (`VOICED_EP`): endpointer overrides by their C field names.
- `VOICED_HUB_DIR`, `VOICED_EP_TRACES`, `VOICED_BRIDGE_DIR`: where the hub checkout, its device traces and the bridge live.

`bun test scripts/voice` runs the C oracle (tuple equality on the 19 device traces and 500 seeded random sequences), the trace labels, the synthetic endpointer cases, capture, `--measure` and a fast run of the guided session on a synthetic fixture. Tests that need the hub checkout or clang skip without them.

## Mac thresholds

Measured 2026-12-17 with `measure-session.ts` (Josh at the desk, built-in mic through ffmpeg): **`abs_on=540`, `abs_off=100`**, the device timings otherwise (`ep-config.ts`). `bun scripts/voice/sweep.ts` on `test/ep_traces/macbook-*`:

| abs_on | passing abs_off | failing at best abs_off |
|---|---|---|
| 100 | none | room, speech-4, tail-1, tail-2 |
| 140 | none | room, tail-2 |
| 220 | none | speech-3 |
| 300 | none | tail-2 |
| 380 | 80-140 | - |
| 440-680 | 60-140 | - |
| 700 | none | speech-5 |
| 800 | none | speech-3, speech-5 |
| 1000 | none | speech-3, speech-5, speech-6 |

The pick is the middle of the passing run (380-680) and of its `abs_off` (60-140). The edges: tail-2 holds a 361 speaker-bleed burst 5.8 s after the guard; above 680 the soft last word of speech-5 ("reply", 602/694) can't resume the turn, so it ends 360 ms early.

Label fixes (each noted in the trace's `# relabel:` header):
- **speech-1** is `xfail`: Josh started late (7.64 s) and the 9 s clip ends mid-sentence. The old 39 pad chunks came from the tail median, so they were speech-level, and are removed.
- **speech-2** paused 2.36 s at the "...". Past the 1000 ms hang that is two turns, so the label is the first phrase.
- **speech-3** ("Yes.") had its label run on to a 2-chunk blip 3.9 s after the word.
- `autoLabel` now labels the first cluster (runs more than the hang apart are separate turns), flags a clip that ends loud, and pads with the clip's floor.

**Typing is `xfail`: energy can't separate it from short words.** Keystroke bursts reach 854-1369, with up to 15 chunks in a row above 120. Typing passes only from `abs_on` 900, where "Yes." (440 ms voiced, fails above 780) and speech-5 fail. At the pick, 25 s of typing gives 2 turns, one with 1480 ms voiced, so no `min_voiced_ms` that keeps "Yes." rejects it. Covered instead by:
1. the mod's `prompt.edit` hold: typing into the prompt holds listening;
2. the miss rule: keystrokes that reach STT transcribe empty, count as misses, and two end the mode.

Silero VAD is the upgrade if J1 shows typing in other apps producing words or ending conversations.

TCC: a child of Claude Code (Bash under Herdr in Ghostty) reads the mic (`micSilent:false`), so no LaunchAgent fallback.
