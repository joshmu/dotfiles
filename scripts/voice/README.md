# voice

The audio side of a hands-free voice loop with an agent session: mic capture,
an energy endpointer, STT, TTS and playback behind an NDJSON protocol. It knows
nothing about the session it serves, and everything it runs lives in this
folder: no other checkout is needed.

| File | What it is |
|---|---|
| `endpointer.ts` | Line-for-line port of the voice device firmware's C endpointer, `hub_endpoint.c` (40 ms chunks, onset / hang / no-speech / cap) |
| `ep-config.ts` | The Mac config: the device timings, with `abs_on` / `abs_off` from the MacBook mic traces |
| `capture.ts` | ffmpeg avfoundation capture (16 kHz s16le mono, 1280-byte chunks), WAV input, `rms()`, the all-zero (permission denied) probe |
| `traces.ts` | The `.rms` trace format, the label check, auto labels, floor padding |
| `voiced.ts` | The sidecar: the NDJSON loop (below), the mic lock, the miss rule; `--measure <s>` prints an `.rms` trace of the input |
| `protocol.ts` | Commands, events, the line splitter, the short-answer list |
| `playback.ts` | ffplay under the shared TTS lock, the `file:` and `null` sinks, the real and fast clocks |
| `engines/index.ts` | Picks the engines for the environment (fixture STT for tests); refuses `say` |
| `engines/stt.ts` | Speech to text for one utterance: Handy's headless CLI (Parakeet), then `whisper-cli` |
| `engines/tts.ts`, `engines/tts_worker.py` | The warm TTS worker (Phonon 31m, voice Harper; Kokoro as the alternative), streamed as 16 kHz PCM |
| `engines/speech-text.ts` | `speakable()`: what a reply sounds like (markdown, code and URLs stripped, 600 characters) |
| `measure-session.ts` | The guided ~4 minute measuring run at the desk (numbers only, no audio kept) |
| `sweep.ts` | Replays the `macbook-*.rms` traces over `abs_on` 100-1500 and `abs_off` 60-400 and picks the thresholds |
| `test/ep_oracle.json` | The C endpointer's frozen output on the device traces, 500 seeded random sequences and the Mac traces: the oracle `endpointer.test.ts` checks against |
| `test/device_traces/` | The device's labelled `.rms` traces (desk speech, room, far speaker) |
| `test/make-fixtures.ts`, `test/fixtures/` | Spoken test clips rendered by the Phonon worker (never `say`), trimmed; `conversation()` splices them with room noise |
| `test/tcc-probe-mod/` | A one-command mod that reads 3 s of mic loudness through `$.process.open` (the permission check for a session's child) |

## The loop

`bun voiced.ts` takes one JSON command per line on stdin and writes one event per line on stdout (types in `protocol.ts`; logs on stderr).

| Command | Effect |
|---|---|
| `{"cmd":"listen","busy":false}` | Arm a fresh endpointer. `busy:true` while the session works: silence never ends the mode, misses don't count. While armed it only updates `busy` |
| `{"cmd":"hold","why":"typing"}` | Read the mic, judge nothing. A `listen` or `hold` sent while speaking replaces that speak's `after` |
| `{"cmd":"speak","id":"t1","text":"...","after":"listen"\|"hold"}` | `speakable()` (whole reply, 600 chars), Phonon stream, play, 300 ms guard, then arm or hold |
| `{"cmd":"stop"}` | Cut the speech (`spoken cut:true`), arm at once |
| `{"cmd":"quit"}` | Release everything, `exit quit`. EOF on stdin is `exit eof` |

Events: `ready`, `state` (armed, hearing, transcribing, held, speaking), `level` (about 8/s while judging), `utterance`, `miss` (`counted:false` while busy), `speaking`, `spoken` (with `heard`, the last whole sentence heard, estimated at 70 ms a character), `error`, `exit` (`no_speech`, `misses`, `quit`, `busy` with `owner`, `mic_silent`, `eof`, `input_end`, `error`).

Rules: half duplex unless `--barge` is live (nothing judged while speaking or for 300 ms after); a miss is an empty transcript or one word not on the short list (yes, no, okay, ok, sure, thanks, go ahead, stop), two in a row end the mode; no spoken exit phrases; voiced holds itself after each utterance until told to listen. One mic owner: `~/.claude/.toggles/convo-active` (`VOICED_LOCK`), `O_EXCL`, a dead owner's file taken over, removed on every exit path.

## Test seams

- `--input mic[:<device>] | <file.wav>` (`VOICED_INPUT`): the default is `mic:MacBook Pro Microphone`, by name, because AirPods also list as an input.
- `--clock real | fast` (`VOICED_CLOCK`): `fast` reads a file as quickly as it is pulled.
- `--ep abs_on=..,hang_ms=..` (`VOICED_EP`): endpointer overrides by their C field names.
- `--partials` (`VOICED_PARTIALS=1`): while an utterance is heard, re-transcribe it about once a second and emit `partial` events (a live preview; the `utterance` event stays the transcript).
- `--barge auto|on|off` (`VOICED_BARGE`, default `auto`): talking cuts a reply and starts the next utterance. Sound over the reply counts once 280 ms of it is voiced and STT finds two words in it, fillers like "mm" and "yeah" aside, or a bare "stop" or "wait" (checked every 200 ms, about 0.15 s each), so typing, coughs and hums don't cut. `auto` does this only when the default output is headphones, by device name (`output.ts`): a reply in AirPods peaks at 186 on the mic and transcribes to nothing (measured 2026-12-17). On speakers the mic hears the reply as loud as Josh. Telling the two apart by matching the transcript against the reply was tried and dropped: the cut worked, but his words garbled where the voices overlapped.
- `--sink speaker | null | file:<dir>` (`VOICED_SINK`): `file:` writes `<id>.wav` of what was heard; both hold each clip for its length on the clock.
- `--trace <file.jsonl>` (`VOICED_TRACE`): every judged chunk's RMS and every event, plus a closing summary (`duplex_overlap`, per-turn `speech_ms`, `ep_ms`, `stt_ms`, `turn_ms`, `first_sound_ms`). Text is redacted unless `--trace-text`.
- `VOICED_TTS=phonon|kokoro|fixture|silence`, `VOICED_STT=fixture` + `VOICED_STT_FIXTURE` (one transcript per line), `VOICED_LOCK`.
- `VOICED_TTS_FAKE=slow:<ms>|sentence:<ms>|fail|failmid|hang` wraps the TTS engine; `VOICED_TTS_VOICE`, `VOICED_TTS_WORKER`, `VOICED_TTS_FIXTURE`, `VOICED_TTS_TIMEOUT_MS` tune it.
- `VOICED_HANDY_BIN`, `VOICED_WHISPER_BIN`, `VOICED_WHISPER_MODEL`: where the STT engines live.

`bun test scripts/voice` runs the loop on spliced fixtures (fast clock, file sink, real Handy STT where the words matter: a 3-turn conversation with a 600 ms pause, `yes`/`stop` as turns, max at 15 s, a cut reply, misses, busy listening, mic_silent, the lock, `say` refused, a text-free trace), the C oracle (tuple equality with its frozen output on the 19 device traces, 500 seeded random sequences and the Mac traces), the trace labels, the synthetic endpointer cases, capture, `--measure` and a fast run of the guided session on a synthetic fixture. Tests that need Handy skip without it.

## Needs on a Mac

- [Handy](https://handy.computer) at `/Applications/Handy.app` (its Parakeet model downloaded), or `whisper-cli` plus a ggml model, for STT.
- `ffmpeg` and `ffplay` (Homebrew `ffmpeg`) for the mic and playback.
- `uv`: `tts_worker.py` is a uv script, so the first reply installs its Python packages and Phonon fetches its model.
- Microphone permission for the terminal app that runs Claude Code; all-zero input exits `mic_silent`.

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
