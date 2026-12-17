// The endpointer config voiced uses on this Mac. The device's hub_ep_defaults
// were tuned on RMS taken after a 30 dB codec gain, so only the timings carry
// over; abs_on / abs_off come from the MacBook mic traces in test/ep_traces
// (picked by sweep.ts). VOICED_EP / --ep override any field.
//
// Measured 2026-12-17 (macbook-*.rms, Josh at the desk, built-in mic through
// ffmpeg avfoundation): every room, speaker-tail and speech trace passes for
// abs_on 380-680 (tail-2's 361 bleed burst sets the floor, speech-5's soft
// "actually" the ceiling) with abs_off 60-140. The pick is the middle of both:
// 160 of margin either side on abs_on, 40 on abs_off. Typing is not separable
// by energy (it passes only from abs_on 900, where speech fails); the mod holds
// listening while Josh types into the prompt, and keystrokes that do reach STT
// transcribe empty and count as misses. See the README's sweep table.
import { DEVICE_DEFAULTS, type EpConfig } from "./endpointer";

export const MAC_DEFAULTS: Readonly<EpConfig> = Object.freeze({
  ...DEVICE_DEFAULTS,
  absOn: 540,
  absOff: 100,
});

export const MAC_DEFAULTS_MEASURED = true;
