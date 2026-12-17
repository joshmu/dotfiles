#!/usr/bin/env -S uv run --quiet --script
# /// script
# requires-python = ">=3.10"
# dependencies = ["ptts==0.8.5", "kokoro-onnx==0.6.1", "numpy", "soxr"]
# ///
"""Warm text-to-speech worker for voiced (tts.ts spawns it on the first reply
it speaks, never at voiced start).

Model (VOICED_TTS_MODEL): phonon (default: Phonon 31m via ptts, voice Harper,
streamed chunk by chunk as it renders) or kokoro (Kokoro-82M via kokoro-onnx,
voice af_bella, one chunk per sentence). VOICED_TTS_VOICE overrides the voice.
Both render 24 kHz; one soxr stream per job resamples to 16 kHz
without seams between chunks.

stdin, one JSON object per line:
  {"id": <u32>, "text": "...", "sentences": ["...", ...]}   synthesize
  {"cancel": <u32>}                                         drop that job (checked between chunks)
stdout, binary frames: type (1 byte) + job id (u32 LE) + length (u32 LE) + payload
  R  ready (model loaded, voice fetched and warmed), id 0
  A  s16le 16 kHz mono PCM
  E  job finished (also after a cancel)
  X  job failed (payload: the exception type, never the text)
Exits after VOICED_TTS_WORKER_IDLE_S (600) idle seconds, or when stdin closes.
"""
import json
import os
import queue
import struct
import sys
import threading
from pathlib import Path

OUT = os.fdopen(os.dup(1), "wb")
os.dup2(2, 1)          # anything a library prints goes to stderr, never into the frame stream

import numpy as np  # noqa: E402
import soxr  # noqa: E402

MODEL = os.environ.get("VOICED_TTS_MODEL", "phonon")
VOICE = os.environ.get("VOICED_TTS_VOICE") or ("Harper" if MODEL == "phonon" else "af_bella")
KOKORO_DIR = Path(os.path.expanduser(os.environ.get("VOICED_KOKORO_MODELS", "~/.cache/kokoro")))
IDLE_S = float(os.environ.get("VOICED_TTS_WORKER_IDLE_S", "600"))
RATE_IN, RATE_OUT = 24000, 16000

jobs: "queue.Queue[dict | None]" = queue.Queue()
cancelled: set[int] = set()
lock = threading.Lock()


def frame(kind: bytes, job: int, payload: bytes = b"") -> None:
    OUT.write(struct.pack("<cII", kind, job, len(payload)) + payload)
    OUT.flush()


def reader() -> None:
    for line in sys.stdin:
        try:
            msg = json.loads(line)
        except json.JSONDecodeError:
            continue
        if "cancel" in msg:
            with lock:
                cancelled.add(int(msg["cancel"]))
        elif "id" in msg:
            jobs.put(msg)
    jobs.put(None)


class Phonon:
    def __init__(self):
        import ptts
        self.tts = ptts.TTS(lang="en", voice_catalog=ptts.DEFAULT_VOICE_CATALOG)

    def chunks(self, msg):
        text = msg.get("text") or " ".join(msg.get("sentences", []))
        for c in self.tts.stream(text, voice=VOICE):
            yield np.asarray(c, dtype=np.float32).reshape(-1)


class Kokoro:
    def __init__(self):
        from kokoro_onnx import Kokoro as K
        self.k = K(str(KOKORO_DIR / "kokoro-v1.0.onnx"), str(KOKORO_DIR / "voices-v1.0.bin"))

    def chunks(self, msg):
        for sentence in msg.get("sentences") or [msg.get("text", "")]:
            samples, rate = self.k.create(sentence, voice=VOICE, speed=1.0, lang="en-us")
            if rate != RATE_IN:
                raise ValueError("unexpected rate")
            yield np.asarray(samples, dtype=np.float32).reshape(-1)


def main() -> int:
    engine = Phonon() if MODEL == "phonon" else Kokoro()
    for _ in engine.chunks({"text": "Ready."}):   # fetch the voice and pay graph init now
        pass
    threading.Thread(target=reader, daemon=True).start()
    frame(b"R", 0)
    while True:
        try:
            msg = jobs.get(timeout=IDLE_S)
        except queue.Empty:
            return 0
        if msg is None:
            return 0
        job = int(msg["id"])
        rs = soxr.ResampleStream(RATE_IN, RATE_OUT, 1, dtype="float32")
        try:
            for chunk in engine.chunks(msg):
                with lock:
                    if job in cancelled:
                        break
                out = rs.resample_chunk(chunk)
                if out.size:
                    frame(b"A", job, (np.clip(out, -1.0, 1.0) * 32767).astype("<i2").tobytes())
            else:
                tail = rs.resample_chunk(np.zeros(0, dtype=np.float32), last=True)
                if tail.size:
                    frame(b"A", job, (np.clip(tail, -1.0, 1.0) * 32767).astype("<i2").tobytes())
            frame(b"E", job)
        except Exception as e:  # noqa: BLE001
            frame(b"X", job, type(e).__name__.encode())
        with lock:
            cancelled.discard(job)


if __name__ == "__main__":
    sys.exit(main())
