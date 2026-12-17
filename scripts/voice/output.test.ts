import { describe, expect, test } from "bun:test";
import { defaultOutput, isHeadphones } from "./output";

describe("output", () => {
  test("headphones by name; speakers and displays are not", () => {
    for (const n of ["Josh’s AirPods Pro 3", "External Headphones", "WH-1000XM5", "Galaxy Buds2"])
      expect(isHeadphones(n)).toBe(true);
    for (const n of ["MacBook Pro Speakers", "DELL U2720Q", "Beats Pill", "JBL Flip 6", ""])
      expect(isHeadphones(n)).toBe(false);
  });

  test("the default output's name, none when nothing is marked", () => {
    const items = [
      { _name: "Display" },
      { _name: "AirPods", coreaudio_default_audio_output_device: "spaudio_yes" },
    ];
    expect(defaultOutput(JSON.stringify({ SPAudioDataType: [{ _items: items }] }))).toBe("AirPods");
    expect(defaultOutput("{}")).toBe("");
  });
});
