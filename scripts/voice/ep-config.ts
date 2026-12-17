// The endpointer config voiced uses on this Mac. The device's hub_ep_defaults
// were tuned on RMS taken after a 30 dB codec gain, so only the timings carry
// over; abs_on / abs_off come from the MacBook mic traces in test/ep_traces
// (picked by sweep.ts). VOICED_EP / --ep override any field.
import { DEVICE_DEFAULTS, type EpConfig } from "./endpointer";

/** PROVISIONAL until the measuring run: abs_on/abs_off are estimates for the
 * built-in mic through ffmpeg avfoundation (no gain), not measured values. */
export const MAC_DEFAULTS: Readonly<EpConfig> = Object.freeze({
  ...DEVICE_DEFAULTS,
  absOn: 200,
  absOff: 60,
});

export const MAC_DEFAULTS_MEASURED = false;
