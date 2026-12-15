#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.10"
# dependencies = [
#   "ptts==0.8.5",
#   "numpy>=1.26",
#   "soundfile>=0.12.1",
# ]
# ///
"""
Phonon 31m TTS provider for the cascade orchestrator (https://github.com/gradium-ai/xn-ptts).

Contract (same as kokoro.py):
  - Reads text from argv (joined) or stdin.
  - Reads JSON provider config from TTS_PROVIDER_CONFIG env var (optional).
  - Writes a 24 kHz mono WAV to /tmp/phonon-<sha1>.wav.
  - Prints the audio path on the last line of stdout.
  - Exits non-zero (silently unless DEBUG=1) if the runtime or voice fails.

The model and voice catalog download on first use into the Hugging Face cache;
setup.sh primes them so the first spoken line is not delayed.
"""

import hashlib
import json
import os
import sys
import tempfile
from pathlib import Path

DEFAULTS = {
    "voice": "Harper",
    "lang": "en",
}

DEBUG = os.environ.get("DEBUG") == "1"


def _read_text() -> str:
    argv_text = " ".join(a for a in sys.argv[1:] if not a.startswith("--")).strip()
    if argv_text:
        return argv_text
    if sys.stdin.isatty():
        return ""
    try:
        return sys.stdin.read().strip()
    except Exception:
        return ""


def _load_config() -> dict:
    raw = os.environ.get("TTS_PROVIDER_CONFIG", "{}")
    try:
        return {**DEFAULTS, **json.loads(raw or "{}")}
    except Exception:
        return DEFAULTS.copy()


def _log(msg: str) -> None:
    if DEBUG:
        print(f"[phonon] {msg}", file=sys.stderr)


def main() -> int:
    text = _read_text()
    if not text:
        return 0

    cfg = _load_config()

    try:
        import numpy as np
        import ptts
        import soundfile as sf
    except ImportError as e:
        _log(f"deps not installed: {e}")
        return 1

    try:
        tts = ptts.TTS(lang=cfg["lang"], voice_catalog=ptts.DEFAULT_VOICE_CATALOG)
        chunks = [np.asarray(c, dtype=np.float32).reshape(-1) for c in tts.stream(text, voice=cfg["voice"])]
        if not chunks:
            _log("no audio produced")
            return 1
        samples = np.clip(np.concatenate(chunks), -1.0, 1.0)
        rate = int(getattr(tts, "sample_rate", 24000))
    except Exception as e:
        _log(f"synth failed: {e}")
        return 1

    digest = hashlib.sha1(f"{text}|{cfg['voice']}".encode("utf-8")).hexdigest()[:12]
    out_path = Path(tempfile.gettempdir()) / f"phonon-{digest}.wav"

    try:
        sf.write(str(out_path), samples, rate, subtype="PCM_16")
    except Exception as e:
        _log(f"write failed: {e}")
        return 1

    print(out_path)
    return 0


if __name__ == "__main__":
    sys.exit(main())
