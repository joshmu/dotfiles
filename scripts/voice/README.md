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

Provisional until the measuring run: `abs_on=200`, `abs_off=60` (estimates, not measured). Measure with:

```
bun ~/dotfiles/scripts/voice/measure-session.ts
```

then `bun scripts/voice/sweep.ts` prints the table and the pick, which goes into `ep-config.ts`.
