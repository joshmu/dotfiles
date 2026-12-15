#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.10"
# dependencies = [
#   "ptts==0.8.5",
# ]
# ///
"""
Phonon 31m TTS provider for the cascade orchestrator (https://github.com/gradium-ai/xn-ptts).

Contract (same as kokoro.py):
  - Reads text from argv (joined) or stdin.
  - Reads JSON provider config from TTS_PROVIDER_CONFIG env var (optional).
  - Writes a 24 kHz mono WAV to /tmp/phonon-<sha1>.wav, reused when the same
    text and voice come again.
  - Prints the audio path on the last line of stdout.
  - Exits non-zero (silently unless DEBUG=1) if the runtime or voice fails.

The model and voice catalog download on first use into the Hugging Face cache;
setup.sh primes them so the first spoken line is not delayed. Later calls load
from that cache offline and only go online if it can't serve the request.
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

# Part of the WAV cache key: a hash of this script, which includes the ptts pin
# in its header, so upgrading the runtime or editing synthesis never replays
# old audio and there is no second pin to keep in step.
SCRIPT_HASH = hashlib.sha1(Path(__file__).read_bytes()).hexdigest()[:8]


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


def _synth_once(ptts, text: str, cfg: dict, path: Path) -> float:
    tts = ptts.TTS(lang=cfg["lang"], voice_catalog=ptts.DEFAULT_VOICE_CATALOG)
    # ptts writes the 16-bit mono WAV itself, so numpy is never imported here.
    return tts.save(str(path), text, voice=cfg["voice"])


def _synth(ptts, text: str, cfg: dict, path: Path) -> float:
    # Offline first: with the model and voice already in the Hugging Face cache,
    # the hub revision check is the slowest part of a call (~0.5-1.5 s of a
    # ~0.2 s run). Go online only when the cache can't serve the request
    # (first use, a new voice, a cleared cache), which also re-primes it.
    if os.environ.get("HF_HUB_OFFLINE"):
        return _synth_once(ptts, text, cfg, path)
    os.environ["HF_HUB_OFFLINE"] = "1"
    try:
        return _synth_once(ptts, text, cfg, path)
    except Exception as e:
        _log(f"offline load failed, retrying online: {e}")
    finally:
        del os.environ["HF_HUB_OFFLINE"]
    return _synth_once(ptts, text, cfg, path)


def main() -> int:
    text = _read_text()
    if not text:
        return 0

    cfg = _load_config()

    # Same text and voice -> same WAV: reuse it (canned Stop lines repeat).
    digest = hashlib.sha1(f"{text}|{cfg['voice']}|{cfg['lang']}|{SCRIPT_HASH}".encode("utf-8")).hexdigest()[:12]
    out_path = Path(tempfile.gettempdir()) / f"phonon-{digest}.wav"
    if out_path.is_file() and out_path.stat().st_size > 44:
        print(out_path)
        return 0

    try:
        import ptts
    except ImportError as e:
        _log(f"deps not installed: {e}")
        return 1

    # Write then rename, so a concurrent call never reuses a half-written WAV.
    tmp_path = out_path.with_suffix(f".{os.getpid()}.tmp.wav")
    try:
        if not _synth(ptts, text, cfg, tmp_path):
            _log("no audio produced")
            return 1
        os.replace(tmp_path, out_path)
    except Exception as e:
        _log(f"synth failed: {e}")
        return 1

    print(out_path)
    return 0


if __name__ == "__main__":
    sys.exit(main())
