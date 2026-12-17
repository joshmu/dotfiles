// Which output macOS plays to. Talking over a reply only works when the mic can't
// hear it: on MacBook speakers a reply reaches the built-in mic as loud as Josh
// (p90 about 2000 against the 540 speech threshold), on AirPods it peaks at 186.
import { execFile } from "node:child_process";

const HEADPHONES =
  /airpods|buds|headphone|headset|earphone|earpod|beats (?!pill)|quietcomfort|\bw[hf]-\d/i;

export const isHeadphones = (name: string): boolean => HEADPHONES.test(name);

/** The default output's name in `system_profiler SPAudioDataType -json`, "" when there is none. */
export function defaultOutput(json: string): string {
  const groups = (JSON.parse(json) as { SPAudioDataType?: { _items?: Record<string, string>[] }[] })
    .SPAudioDataType;
  const items = (groups ?? []).flatMap((g) => g._items ?? []);
  return items.find((i) => i.coreaudio_default_audio_output_device)?._name ?? "";
}

/** True when replies play in headphones now; about 0.15 s, and false on any failure. */
export function onHeadphones(): Promise<boolean> {
  return new Promise((res) => {
    execFile(
      "/usr/sbin/system_profiler",
      ["SPAudioDataType", "-json"],
      { timeout: 3000 },
      (err, out) => {
        try {
          res(!err && isHeadphones(defaultOutput(out)));
        } catch {
          res(false);
        }
      },
    );
  });
}
