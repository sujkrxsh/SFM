"""
SFM Local Speech Sidecar — Curated 22-Voice Local Host Roster (Female & Male)

Security & Lifecycle Invariants:
- Loopback-only (`127.0.0.1`), ephemeral OS port, random 32-byte per-session Bearer token.
- Strict 22-voice Pydantic allowlist (12 female + 10 male across Pocket TTS & Kokoro-82M ONNX);
  returns HTTP 422 on any unlisted or path-traversal voiceProfileId.
- Explicit user-triggered provisioning ONLY (`POST /provision`) — zero automatic downloads at startup.
- Lazy-imports `torch` / `pocket_tts` ONLY when a Pocket voice is provisioned or synthesized,
  keeping `torchLoaded: false` in Kokoro-only mode.
- Low-memory ONNX Runtime SessionOptions (`enable_cpu_mem_arena=False`, `enable_mem_pattern=False`,
  `intra_op_num_threads=4`) + Windows `SetProcessWorkingSetSize(-1, -1)` idle trim.
- Single-flight synthesis lock with instant `< 150 ms` preemption & cancellation via `threading.Event`.
- Zero-base64 binary frame: `[uint32BE jsonMetaLen][UTF-8 JSON meta][24 kHz mono PCM16 WAV bytes]`.
- Parent-PID watchdog exits automatically if the Electron main process dies.
"""

from __future__ import annotations

import argparse
import ctypes
import gc
import hashlib
import io
import json
import os
import random
import re
import socket
import struct
import sys
import threading
import time
import urllib.request
import wave
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal

import numpy as np
import uvicorn
from fastapi import Depends, FastAPI, Header, HTTPException, Response
from pydantic import BaseModel, Field, field_validator

POCKET_RELAXED_TEMP = 0.66
POCKET_NORMAL_TEMP = 0.78
KOKORO_RELAXED_SPEED = 0.92
KOKORO_NORMAL_SPEED = 1.00
KOKORO_BLEND_RELAXED_SPEED = 0.91
KOKORO_BLEND_NORMAL_SPEED = 0.98
BOUNDARY_FADE_MS = 6.0

KOKORO_ONNX_FILENAME = "kokoro-v1.0.onnx"
KOKORO_VOICES_FILENAME = "voices-v1.0.bin"
KOKORO_ONNX_URL = (
    "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/"
    "kokoro-v1.0.onnx"
)
KOKORO_VOICES_URL = (
    "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/"
    "voices-v1.0.bin"
)


@dataclass(frozen=True)
class VoicePresetSpec:
    id: str
    engine: Literal["pocket", "kokoro"]
    gender: Literal["female", "male"]
    preset_key: str
    lang: str = "en-us"
    blend: tuple[tuple[str, float], ...] | None = None
    relaxed_speed: float = KOKORO_RELAXED_SPEED
    normal_speed: float = KOKORO_NORMAL_SPEED


ALLOWED_VOICE_SPECS: dict[str, VoicePresetSpec] = {
    # --- Female Voices (12 — all beta voices restored) ---
    "pocket:azelma": VoicePresetSpec("pocket:azelma", "pocket", "female", "azelma"),
    "pocket:alba": VoicePresetSpec("pocket:alba", "pocket", "female", "alba"),
    "pocket:fantine": VoicePresetSpec("pocket:fantine", "pocket", "female", "fantine"),
    "pocket:cosette": VoicePresetSpec("pocket:cosette", "pocket", "female", "cosette"),
    "pocket:eponine": VoicePresetSpec("pocket:eponine", "pocket", "female", "eponine"),
    "kokoro:velvet_blend": VoicePresetSpec(
        "kokoro:velvet_blend",
        "kokoro",
        "female",
        "velvet_blend",
        lang="en-us",
        blend=(("af_heart", 0.60), ("af_nicole", 0.40)),
        relaxed_speed=KOKORO_BLEND_RELAXED_SPEED,
        normal_speed=KOKORO_BLEND_NORMAL_SPEED,
    ),
    "kokoro:af_nicole": VoicePresetSpec("kokoro:af_nicole", "kokoro", "female", "af_nicole", lang="en-us"),
    "kokoro:af_heart": VoicePresetSpec("kokoro:af_heart", "kokoro", "female", "af_heart", lang="en-us"),
    "kokoro:af_bella": VoicePresetSpec("kokoro:af_bella", "kokoro", "female", "af_bella", lang="en-us"),
    "kokoro:af_sky": VoicePresetSpec("kokoro:af_sky", "kokoro", "female", "af_sky", lang="en-us"),
    "kokoro:bf_emma": VoicePresetSpec("kokoro:bf_emma", "kokoro", "female", "bf_emma", lang="en-gb"),
    "kokoro:bf_isabella": VoicePresetSpec(
        "kokoro:bf_isabella", "kokoro", "female", "bf_isabella", lang="en-gb"
    ),
    # --- Male Voices (10 — calm FM roster across Pocket & Kokoro) ---
    "pocket:marius": VoicePresetSpec("pocket:marius", "pocket", "male", "marius"),
    "pocket:javert": VoicePresetSpec("pocket:javert", "pocket", "male", "javert"),
    "pocket:jean": VoicePresetSpec("pocket:jean", "pocket", "male", "jean"),
    "kokoro:midnight_blend": VoicePresetSpec(
        "kokoro:midnight_blend",
        "kokoro",
        "male",
        "midnight_blend",
        lang="en-us",
        blend=(("am_michael", 0.55), ("am_onyx", 0.45)),
        relaxed_speed=KOKORO_BLEND_RELAXED_SPEED,
        normal_speed=KOKORO_BLEND_NORMAL_SPEED,
    ),
    "kokoro:am_michael": VoicePresetSpec("kokoro:am_michael", "kokoro", "male", "am_michael", lang="en-us"),
    "kokoro:am_onyx": VoicePresetSpec("kokoro:am_onyx", "kokoro", "male", "am_onyx", lang="en-us"),
    "kokoro:am_fenrir": VoicePresetSpec("kokoro:am_fenrir", "kokoro", "male", "am_fenrir", lang="en-us"),
    "kokoro:am_echo": VoicePresetSpec("kokoro:am_echo", "kokoro", "male", "am_echo", lang="en-us"),
    "kokoro:bm_george": VoicePresetSpec("kokoro:bm_george", "kokoro", "male", "bm_george", lang="en-gb"),
    "kokoro:bm_daniel": VoicePresetSpec("kokoro:bm_daniel", "kokoro", "male", "bm_daniel", lang="en-gb"),
}

ALLOWED_VOICE_IDS: frozenset[str] = frozenset(ALLOWED_VOICE_SPECS.keys())
CUSTOM_VOICE_ID_RE = re.compile(r"^custom:[a-z0-9][a-z0-9_-]{0,63}$")


def get_rss_mb() -> float:
    if sys.platform == "win32":
        try:
            class PROCESS_MEMORY_COUNTERS(ctypes.Structure):
                _fields_ = [
                    ("cb", ctypes.c_ulong),
                    ("PageFaultCount", ctypes.c_ulong),
                    ("PeakWorkingSetSize", ctypes.c_size_t),
                    ("WorkingSetSize", ctypes.c_size_t),
                    ("QuotaPeakPagedPoolUsage", ctypes.c_size_t),
                    ("QuotaPagedPoolUsage", ctypes.c_size_t),
                    ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t),
                    ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
                    ("PagefileUsage", ctypes.c_size_t),
                    ("PeakPagefileUsage", ctypes.c_size_t),
                ]

            pmc = PROCESS_MEMORY_COUNTERS()
            pmc.cb = ctypes.sizeof(pmc)
            handle = ctypes.windll.kernel32.GetCurrentProcess()
            if ctypes.windll.psapi.GetProcessMemoryInfo(handle, ctypes.byref(pmc), pmc.cb):
                return round(pmc.WorkingSetSize / (1024.0 * 1024.0), 1)
        except Exception:
            pass
    return 0.0


def trim_working_set_windows() -> None:
    """Ask Windows to trim idle working-set pages back to OS standby after synthesis."""
    gc.collect()
    if sys.platform == "win32":
        try:
            handle = ctypes.windll.kernel32.GetCurrentProcess()
            ctypes.windll.kernel32.SetProcessWorkingSetSize(
                handle, ctypes.c_size_t(-1), ctypes.c_size_t(-1)
            )
        except Exception:
            pass


def is_parent_alive(parent_pid: int) -> bool:
    if parent_pid <= 0:
        return True
    if sys.platform == "win32":
        PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
        STILL_ACTIVE = 259
        handle = ctypes.windll.kernel32.OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION, False, parent_pid
        )
        if not handle:
            return False
        try:
            exit_code = ctypes.c_ulong()
            if not ctypes.windll.kernel32.GetExitCodeProcess(handle, ctypes.byref(exit_code)):
                return False
            return exit_code.value == STILL_ACTIVE
        finally:
            ctypes.windll.kernel32.CloseHandle(handle)
    try:
        os.kill(parent_pid, 0)
        return True
    except OSError:
        return False


def start_parent_watchdog(parent_pid: int, shutdown_event: threading.Event) -> None:
    if parent_pid <= 0:
        return

    def _watch() -> None:
        while not shutdown_event.is_set():
            if not is_parent_alive(parent_pid):
                os._exit(0)
            time.sleep(1.0)

    t = threading.Thread(target=_watch, daemon=True, name="parent-watchdog")
    t.start()


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def compute_inter_phrase_pause_ms(phrase: str, jitter_ms: int | None = None) -> int:
    text = phrase.strip()
    if text.endswith("...") or text.endswith("\u2026"):
        base = 270
    elif text.endswith(".") or text.endswith("?") or text.endswith("!"):
        base = 190
    elif text.endswith(",") or text.endswith("\u2014") or text.endswith("-"):
        base = 95
    else:
        base = 175
    delta = random.randint(-20, 20) if jitter_ms is None else jitter_ms
    return max(60, base + delta)


def apply_boundary_fade(
    samples: np.ndarray, sample_rate: int, fade_ms: float = BOUNDARY_FADE_MS
) -> np.ndarray:
    arr = np.asarray(samples, dtype=np.float32).reshape(-1)
    n = arr.shape[0]
    if n < 4 or fade_ms <= 0:
        return arr
    fade_samples = min(n // 2, max(1, int(round(sample_rate * fade_ms / 1000.0))))
    out = arr.copy()
    ramp = np.linspace(0.0, 1.0, fade_samples, dtype=np.float32)
    out[:fade_samples] *= ramp
    out[-fade_samples:] *= ramp[::-1]
    return out


def check_kokoro_runtime() -> tuple[bool, str | None]:
    try:
        import kokoro_onnx  # noqa: F401
        return True, None
    except Exception as exc:
        return False, f"kokoro-onnx unavailable: {exc}"


def _download_verified_file(url: str, dest_path: Path, min_bytes: int) -> None:
    dest_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = dest_path.with_suffix(dest_path.suffix + f".{os.getpid()}.tmp")
    req = urllib.request.Request(url, headers={"User-Agent": "SFM-Desktop-Radio/1.0"})
    try:
        with urllib.request.urlopen(req, timeout=180) as resp, tmp_path.open("wb") as out_f:
            first_chunk = True
            total = 0
            while True:
                chunk = resp.read(1024 * 512)
                if not chunk:
                    break
                if first_chunk:
                    first_chunk = False
                    head = chunk[:64].lstrip().lower()
                    if head.startswith(b"<!doctype") or head.startswith(b"<html"):
                        raise RuntimeError("Download returned HTML instead of binary voice weights.")
                out_f.write(chunk)
                total += len(chunk)
        if total < min_bytes:
            raise RuntimeError(f"Downloaded file {dest_path.name} was truncated ({total} bytes).")
        os.replace(tmp_path, dest_path)
    except Exception:
        if tmp_path.exists():
            try:
                tmp_path.unlink()
            except OSError:
                pass
        raise


def _validate_curated_voice_id(v: str) -> str:
    if v not in ALLOWED_VOICE_IDS:
        raise ValueError(f"Voice profile '{v}' is not in SFM's curated 22-voice allowlist")
    return v


def _validate_allowed_voice_id(v: str) -> str:
    if v in ALLOWED_VOICE_IDS or CUSTOM_VOICE_ID_RE.match(v):
        return v
    raise ValueError(f"Voice profile '{v}' is not in SFM's allowlist or valid custom:* format")


class ProvisionVoiceRequest(BaseModel):
    voiceProfileId: str = Field(..., min_length=1, max_length=64)

    @field_validator("voiceProfileId")
    @classmethod
    def _val_voice(cls, v: str) -> str:
        return _validate_curated_voice_id(v)


class SelectVoiceRequest(BaseModel):
    voiceProfileId: str = Field(..., min_length=1, max_length=72)
    pace: Literal["relaxed", "normal"] = "relaxed"

    @field_validator("voiceProfileId")
    @classmethod
    def _val_voice(cls, v: str) -> str:
        return _validate_allowed_voice_id(v)


class SynthesizeRequest(BaseModel):
    requestId: str = Field(..., min_length=1, max_length=128)
    phrases: list[str] = Field(..., min_length=1, max_length=8)
    voiceProfileId: str | None = Field(default=None, max_length=72)
    pace: Literal["relaxed", "normal"] | None = None

    @field_validator("voiceProfileId")
    @classmethod
    def _val_opt_voice(cls, v: str | None) -> str | None:
        if v is None:
            return None
        return _validate_allowed_voice_id(v)

    @field_validator("phrases")
    @classmethod
    def _val_phrases(cls, items: list[str]) -> list[str]:
        cleaned: list[str] = []
        for p in items:
            t = p.strip()
            if not t:
                raise ValueError("Empty phrase not allowed")
            if len(t) > 220:
                raise ValueError("Phrase exceeds 220 char cap")
            cleaned.append(t)
        return cleaned


class CancelRequest(BaseModel):
    requestId: str = Field(..., min_length=1, max_length=128)


class LocalSpeechEngine:
    def __init__(self, voices_dir: Path) -> None:
        self.voices_dir = voices_dir
        self.voices_dir.mkdir(parents=True, exist_ok=True)
        self.kokoro_dir = self.voices_dir / "kokoro"
        self.pocket_dir = self.voices_dir / "pocket"
        self.custom_dir = self.voices_dir / "custom"

        self.active_voice_id: str | None = None
        self.active_engine: Literal["pocket", "kokoro"] | None = None
        self.pace: Literal["relaxed", "normal"] = "relaxed"

        self.pocket_model: Any | None = None
        self.pocket_voice_states: dict[str, Any] = {}
        self.voice_state: Any | None = None

        self.kokoro_model: Any | None = None
        self.custom_kokoro_models: dict[str, Any] = {}
        self.kokoro_available, self.kokoro_blocker = check_kokoro_runtime()

        self.sample_rate: int = 24000
        self.voice_ready: bool = False
        self.voice_sha256: str | None = None
        self.last_error: str | None = None

        self._synth_lock = threading.Lock()
        self._state_lock = threading.Lock()
        self._active_req_id: str | None = None
        self._active_stop: threading.Event | None = None
        self._sha_cache: dict[str, tuple[int, float, str]] = {}

    def _resolve_contained_path(self, rel_path: str) -> Path:
        if not rel_path or os.path.isabs(rel_path) or ".." in Path(rel_path).parts:
            raise ValueError("Custom voice path escapes voices directory")
        voices_root = os.path.realpath(str(self.voices_dir))
        candidate = os.path.realpath(str(self.voices_dir / rel_path))
        if os.path.commonpath([voices_root, candidate]) != voices_root:
            raise ValueError("Custom voice path escapes voices directory")
        return Path(candidate)

    def _load_custom_registry_entry(self, voice_id: str) -> dict[str, Any]:
        if not CUSTOM_VOICE_ID_RE.match(voice_id):
            raise ValueError(f"Invalid custom voice ID '{voice_id}'")
        reg_path = self.custom_dir / "registry.json"
        if not reg_path.is_file():
            raise ValueError(f"Custom voice '{voice_id}' is not registered")
        try:
            data = json.loads(reg_path.read_text(encoding="utf-8"))
        except Exception as exc:
            raise ValueError(f"Custom voice registry unreadable: {exc}") from exc
        entries = data.get("voices") if isinstance(data, dict) else None
        if not isinstance(entries, list):
            raise ValueError(f"Custom voice '{voice_id}' is not registered")
        for item in entries:
            if isinstance(item, dict) and item.get("id") == voice_id:
                return item
        raise ValueError(f"Custom voice '{voice_id}' is not registered")

    def pocket_voice_path(self, preset_key: str) -> Path:
        nested = self.pocket_dir / f"{preset_key}.safetensors"
        if nested.is_file():
            return nested
        legacy = self.voices_dir / f"{preset_key}.safetensors"
        if legacy.is_file():
            return legacy
        return nested

    def kokoro_asset_paths(self) -> tuple[Path, Path]:
        return (
            self.kokoro_dir / KOKORO_ONNX_FILENAME,
            self.kokoro_dir / KOKORO_VOICES_FILENAME,
        )

    def is_kokoro_provisioned(self) -> bool:
        onnx_path, voices_path = self.kokoro_asset_paths()
        return (
            onnx_path.is_file()
            and onnx_path.stat().st_size > 1024
            and voices_path.is_file()
            and voices_path.stat().st_size > 1024
        )

    def is_voice_provisioned(self, voice_id: str) -> bool:
        spec = ALLOWED_VOICE_SPECS.get(voice_id)
        if spec is None:
            return False
        if spec.engine == "kokoro":
            return self.is_kokoro_provisioned()
        p = self.pocket_voice_path(spec.preset_key)
        return p.is_file() and p.stat().st_size >= 32

    def _cached_sha256(self, path: Path) -> str | None:
        if not path.is_file():
            return None
        stat = path.stat()
        key = str(path)
        prev = self._sha_cache.get(key)
        if prev and prev[0] == stat.st_size and prev[1] == stat.st_mtime:
            return prev[2]
        digest = sha256_file(path)
        self._sha_cache[key] = (stat.st_size, stat.st_mtime, digest)
        return digest

    def provisioned_voice_ids(self) -> list[str]:
        return [vid for vid in ALLOWED_VOICE_SPECS if self.is_voice_provisioned(vid)]

    def _ensure_pocket_model(self) -> Any:
        temp = POCKET_RELAXED_TEMP if self.pace == "relaxed" else POCKET_NORMAL_TEMP
        if self.pocket_model is not None:
            if hasattr(self.pocket_model, "temp"):
                try:
                    self.pocket_model.temp = temp
                except Exception:
                    pass
            return self.pocket_model
        # Lazy import: PyTorch / pocket_tts is never imported in Kokoro-only sessions
        from pocket_tts import TTSModel

        self.pocket_model = TTSModel.load_model(temp=temp)
        self.sample_rate = int(getattr(self.pocket_model, "sample_rate", 24000))
        return self.pocket_model

    def _load_kokoro_session(self, onnx_path: Path, voices_path: Path) -> Any:
        from kokoro_onnx import Kokoro

        try:
            import onnxruntime as ort

            sess_opts = ort.SessionOptions()
            sess_opts.enable_cpu_mem_arena = False
            sess_opts.enable_mem_pattern = False
            sess_opts.intra_op_num_threads = 4
            session = ort.InferenceSession(
                str(onnx_path),
                sess_options=sess_opts,
                providers=["CPUExecutionProvider"],
            )
            if hasattr(Kokoro, "from_session"):
                return Kokoro.from_session(session, str(voices_path))
            return Kokoro(str(onnx_path), str(voices_path))
        except Exception:
            return Kokoro(str(onnx_path), str(voices_path))

    def _ensure_kokoro_model(self) -> Any:
        if not self.kokoro_available and self.kokoro_model is None:
            raise RuntimeError(
                self.kokoro_blocker or "kokoro-onnx is not installed in this Python runtime"
            )
        if self.kokoro_model is not None:
            return self.kokoro_model
        onnx_path, voices_path = self.kokoro_asset_paths()
        if not self.is_kokoro_provisioned():
            raise FileNotFoundError(
                "Kokoro-82M weights are not provisioned yet. Click Setup on any Kokoro voice first."
            )

        self.kokoro_model = self._load_kokoro_session(onnx_path, voices_path)
        self.sample_rate = 24000
        return self.kokoro_model

    def _load_custom_voice(self, voice_id: str) -> tuple[Literal["pocket", "kokoro"], VoicePresetSpec | None, Any | None]:
        entry = self._load_custom_registry_entry(voice_id)
        engine_kind = entry.get("engine", "pocket")
        rel_primary = str(entry.get("relativePrimaryPath") or "")
        primary_path = self._resolve_contained_path(rel_primary)
        if not primary_path.is_file():
            raise FileNotFoundError(f"Custom voice file missing for '{voice_id}'")

        if engine_kind == "kokoro":
            if not self.kokoro_available and voice_id not in self.custom_kokoro_models:
                raise RuntimeError(
                    self.kokoro_blocker or "kokoro-onnx is not installed in this Python runtime"
                )
            rel_secondary = str(entry.get("relativeSecondaryPath") or "")
            secondary_path = self._resolve_contained_path(rel_secondary)
            if not secondary_path.is_file():
                raise FileNotFoundError(f"Custom Kokoro voices .bin missing for '{voice_id}'")
            model = self.custom_kokoro_models.get(voice_id)
            if model is None:
                model = self._load_kokoro_session(primary_path, secondary_path)
                self.custom_kokoro_models[voice_id] = model
            speaker_key = str(entry.get("kokoroSpeakerKey") or "af_heart")
            spec = VoicePresetSpec(voice_id, "kokoro", "female", speaker_key, lang="en-us")
            self.voice_sha256 = self._cached_sha256(primary_path) or "custom-kokoro"
            self.sample_rate = 24000
            self.voice_ready = True
            self.last_error = None
            return "kokoro", spec, model

        model = self._ensure_pocket_model()
        cache_key = f"{voice_id}:{primary_path.stat().st_mtime_ns}"
        if cache_key not in self.pocket_voice_states:
            self.pocket_voice_states[cache_key] = model.get_state_for_audio_prompt(str(primary_path))
        self.voice_state = self.pocket_voice_states[cache_key]
        self.voice_sha256 = self._cached_sha256(primary_path)
        self.sample_rate = int(getattr(model, "sample_rate", 24000))
        self.voice_ready = True
        self.last_error = None
        return "pocket", None, None

    def _load_pocket_preset(self, spec: VoicePresetSpec) -> None:
        voice_path = self.pocket_voice_path(spec.preset_key)
        if not voice_path.is_file():
            raise FileNotFoundError(
                f"Pocket preset '{spec.preset_key}' is not provisioned yet. Click Setup first."
            )
        model = self._ensure_pocket_model()
        if spec.id not in self.pocket_voice_states:
            self.pocket_voice_states[spec.id] = model.get_state_for_audio_prompt(str(voice_path))
        self.voice_state = self.pocket_voice_states[spec.id]
        self.voice_sha256 = self._cached_sha256(voice_path)
        self.sample_rate = int(getattr(model, "sample_rate", 24000))
        self.voice_ready = True
        self.last_error = None

    def _load_kokoro_preset(self, spec: VoicePresetSpec) -> None:
        model = self._ensure_kokoro_model()
        # Validate style resolution immediately so missing speaker keys fail fast
        self._resolve_kokoro_style(model, spec)
        onnx_path, _ = self.kokoro_asset_paths()
        self.voice_sha256 = self._cached_sha256(onnx_path) or "kokoro-inmemory"
        self.sample_rate = 24000
        self.voice_ready = True
        self.last_error = None

    def _resolve_kokoro_style(self, model: Any, spec: VoicePresetSpec) -> Any:
        if spec.blend:
            acc: np.ndarray | None = None
            for base_name, weight in spec.blend:
                vec = np.asarray(model.get_voice_style(base_name), dtype=np.float32)
                scaled = vec * np.float32(weight)
                acc = scaled if acc is None else (acc + scaled)
            assert acc is not None
            return acc
        return model.get_voice_style(spec.preset_key)

    def provision_voice(self, voice_id: str) -> dict[str, Any]:
        spec = ALLOWED_VOICE_SPECS[voice_id]
        with self._synth_lock:
            try:
                if spec.engine == "kokoro":
                    if not self.kokoro_available and self.kokoro_model is None:
                        raise RuntimeError(
                            self.kokoro_blocker or "kokoro-onnx is not installed in this Python runtime"
                        )
                    onnx_path, voices_path = self.kokoro_asset_paths()
                    if not onnx_path.is_file() or onnx_path.stat().st_size <= 1024:
                        _download_verified_file(KOKORO_ONNX_URL, onnx_path, min_bytes=1_000_000)
                    if not voices_path.is_file() or voices_path.stat().st_size <= 1024:
                        _download_verified_file(KOKORO_VOICES_URL, voices_path, min_bytes=100_000)
                    self.active_voice_id = spec.id
                    self.active_engine = "kokoro"
                    self._load_kokoro_preset(spec)
                else:
                    voice_path = self.pocket_dir / f"{spec.preset_key}.safetensors"
                    voice_path.parent.mkdir(parents=True, exist_ok=True)
                    model = self._ensure_pocket_model()
                    if not voice_path.is_file() or voice_path.stat().st_size < 32:
                        state = model.get_state_for_audio_prompt(spec.preset_key)
                        tmp_path = voice_path.with_suffix(f".{os.getpid()}.tmp")
                        try:
                            from pocket_tts import export_model_state

                            export_model_state(state, str(tmp_path))
                        except Exception:
                            from safetensors.torch import save_file

                            if isinstance(state, dict):
                                tensors = {k: v for k, v in state.items() if hasattr(v, "shape")}
                                save_file(tensors, str(tmp_path))
                            else:
                                raise
                        os.replace(tmp_path, voice_path)
                        self.pocket_voice_states[spec.id] = state
                    self.active_voice_id = spec.id
                    self.active_engine = "pocket"
                    self._load_pocket_preset(spec)
                trim_working_set_windows()
                return self.health_dict()
            except Exception as exc:
                self.last_error = str(exc)
                raise

    def select_voice(
        self,
        voice_id: str,
        pace: Literal["relaxed", "normal"] = "relaxed",
    ) -> dict[str, Any]:
        with self._synth_lock:
            self.pace = pace
            try:
                if voice_id in ALLOWED_VOICE_SPECS:
                    spec = ALLOWED_VOICE_SPECS[voice_id]
                    self.active_voice_id = spec.id
                    self.active_engine = spec.engine
                    if spec.engine == "kokoro":
                        self._load_kokoro_preset(spec)
                    else:
                        self._load_pocket_preset(spec)
                elif CUSTOM_VOICE_ID_RE.match(voice_id):
                    engine_kind, _, _ = self._load_custom_voice(voice_id)
                    self.active_voice_id = voice_id
                    self.active_engine = engine_kind
                else:
                    raise ValueError(f"Unknown voice ID '{voice_id}'")
            except Exception as exc:
                self.voice_ready = False
                self.last_error = str(exc)
                raise
            trim_working_set_windows()
            return self.health_dict()

    def cancel(self, request_id: str) -> bool:
        with self._state_lock:
            if self._active_req_id == request_id and self._active_stop is not None:
                self._active_stop.set()
                return True
            return False

    def _synthesize_pocket_phrase(self, text: str, stop_ev: threading.Event) -> np.ndarray | None:
        if self.pocket_model is None or self.voice_state is None:
            raise RuntimeError("Pocket TTS model is not loaded")
        chunks: list[np.ndarray] = []
        for chunk in self.pocket_model.generate_audio_stream(self.voice_state, text, stop=stop_ev):
            if stop_ev.is_set():
                return None
            if hasattr(chunk, "detach"):
                arr = chunk.detach().cpu().numpy().astype(np.float32).reshape(-1)
            else:
                arr = np.asarray(chunk, dtype=np.float32).reshape(-1)
            if arr.size > 0:
                chunks.append(arr)
        if stop_ev.is_set() or not chunks:
            return None
        return np.concatenate(chunks)

    def _synthesize_kokoro_phrase(
        self,
        spec: VoicePresetSpec,
        text: str,
        stop_ev: threading.Event,
        model_override: Any | None = None,
    ) -> np.ndarray | None:
        model = model_override or self.kokoro_model
        if model is None:
            raise RuntimeError("Kokoro ONNX model is not loaded")
        if stop_ev.is_set():
            return None
        style = self._resolve_kokoro_style(model, spec)
        speed = spec.relaxed_speed if self.pace == "relaxed" else spec.normal_speed
        samples, sr = model.create(
            text, voice=style, speed=speed, lang=spec.lang, trim=True
        )
        if stop_ev.is_set():
            return None
        self.sample_rate = int(sr)
        return np.asarray(samples, dtype=np.float32).reshape(-1)

    def synthesize(self, req: SynthesizeRequest) -> tuple[dict[str, Any], bytes] | None:
        stop_ev = threading.Event()
        with self._state_lock:
            if self._active_stop is not None:
                self._active_stop.set()
            self._active_req_id = req.requestId
            self._active_stop = stop_ev

        with self._synth_lock:
            if stop_ev.is_set():
                return None
            try:
                target_id = req.voiceProfileId or self.active_voice_id
                if not target_id:
                    raise RuntimeError("No voice profile is selected.")

                if req.pace:
                    self.pace = req.pace

                active_spec: VoicePresetSpec | None = None
                custom_kokoro_model: Any | None = None
                engine_kind: Literal["pocket", "kokoro"]

                if target_id in ALLOWED_VOICE_SPECS:
                    active_spec = ALLOWED_VOICE_SPECS[target_id]
                    engine_kind = active_spec.engine
                    if target_id != self.active_voice_id or not self.voice_ready:
                        self.active_voice_id = active_spec.id
                        self.active_engine = active_spec.engine
                        if active_spec.engine == "kokoro":
                            self._load_kokoro_preset(active_spec)
                        else:
                            self._load_pocket_preset(active_spec)
                    elif active_spec.engine == "pocket" and self.pocket_model is not None:
                        self._ensure_pocket_model()
                elif CUSTOM_VOICE_ID_RE.match(target_id):
                    engine_kind, active_spec, custom_kokoro_model = self._load_custom_voice(target_id)
                    self.active_voice_id = target_id
                    self.active_engine = engine_kind
                else:
                    raise ValueError(f"Unknown voice profile '{target_id}'")

                sr = self.sample_rate
                audio_parts: list[np.ndarray] = []
                cues: list[dict[str, Any]] = []
                cursor_samples = 0

                for idx, phrase in enumerate(req.phrases):
                    if stop_ev.is_set():
                        return None
                    if engine_kind == "kokoro":
                        assert active_spec is not None
                        wav_f32 = self._synthesize_kokoro_phrase(
                            active_spec, phrase, stop_ev, model_override=custom_kokoro_model
                        )
                    else:
                        wav_f32 = self._synthesize_pocket_phrase(phrase, stop_ev)

                    if wav_f32 is None or stop_ev.is_set():
                        return None

                    sr = self.sample_rate
                    faded = apply_boundary_fade(wav_f32, sr, BOUNDARY_FADE_MS)
                    start_ms = int(round((cursor_samples / sr) * 1000.0))
                    cursor_samples += faded.shape[0]
                    end_ms = int(round((cursor_samples / sr) * 1000.0))
                    audio_parts.append(faded)
                    cues.append({"startMs": start_ms, "endMs": end_ms, "text": phrase})

                    if idx < len(req.phrases) - 1:
                        pause_ms = compute_inter_phrase_pause_ms(phrase)
                        pause_samples = int(round((pause_ms / 1000.0) * sr))
                        audio_parts.append(np.zeros(pause_samples, dtype=np.float32))
                        cursor_samples += pause_samples

                if stop_ev.is_set() or not audio_parts:
                    return None

                merged = np.concatenate(audio_parts)
                clipped = np.clip(merged, -1.0, 1.0)
                pcm16 = (clipped * 32767.0).astype("<i2")

                buf = io.BytesIO()
                with wave.open(buf, "wb") as wf:
                    wf.setnchannels(1)
                    wf.setsampwidth(2)
                    wf.setframerate(sr)
                    wf.writeframes(pcm16.tobytes())

                duration_ms = int(round((cursor_samples / sr) * 1000.0))
                meta = {
                    "requestId": req.requestId,
                    "sampleRate": sr,
                    "channels": 1,
                    "sampleFormat": "pcm_s16le",
                    "durationMs": duration_ms,
                    "cues": cues,
                }
                return meta, buf.getvalue()
            finally:
                with self._state_lock:
                    if self._active_req_id == req.requestId:
                        self._active_req_id = None
                        self._active_stop = None
                trim_working_set_windows()

    def health_dict(self) -> dict[str, Any]:
        with self._state_lock:
            busy = self._active_req_id is not None
        return {
            "status": "warm" if self.voice_ready else "needs_setup",
            "voiceReady": self.voice_ready,
            "sampleRate": self.sample_rate,
            "rssMb": get_rss_mb(),
            "busy": busy,
            "sha256": self.voice_sha256,
            "activeVoiceId": self.active_voice_id,
            "activeEngine": self.active_engine,
            "pace": self.pace,
            "torchLoaded": "torch" in sys.modules,
            "kokoroAvailable": self.kokoro_available,
            "kokoroBlocker": self.kokoro_blocker,
            "provisionedVoices": self.provisioned_voice_ids(),
            "error": self.last_error,
        }


def encode_binary_frame(meta: dict[str, Any], wav_bytes: bytes) -> bytes:
    meta_bytes = json.dumps(meta, separators=(",", ":")).encode("utf-8")
    return struct.pack(">I", len(meta_bytes)) + meta_bytes + wav_bytes


def create_app(engine: LocalSpeechEngine, auth_token: str) -> FastAPI:
    app = FastAPI(title="SFM Local Speech Sidecar", docs_url=None, redoc_url=None, openapi_url=None)

    def require_auth(authorization: str | None = Header(default=None)) -> None:
        if not authorization or authorization != f"Bearer {auth_token}":
            raise HTTPException(status_code=401, detail="Unauthorized")

    @app.get("/health", dependencies=[Depends(require_auth)])
    def health() -> dict[str, Any]:
        return engine.health_dict()

    @app.post("/provision", dependencies=[Depends(require_auth)])
    def provision(req: ProvisionVoiceRequest) -> dict[str, Any]:
        try:
            return engine.provision_voice(req.voiceProfileId)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        except Exception as exc:
            raise HTTPException(status_code=500, detail=str(exc)) from exc

    @app.post("/select-voice", dependencies=[Depends(require_auth)])
    def select_voice(req: SelectVoiceRequest) -> dict[str, Any]:
        try:
            return engine.select_voice(voice_id=req.voiceProfileId, pace=req.pace)
        except FileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        except Exception as exc:
            raise HTTPException(status_code=500, detail=str(exc)) from exc

    @app.post("/synthesize", dependencies=[Depends(require_auth)])
    def synthesize(req: SynthesizeRequest) -> Response:
        try:
            res = engine.synthesize(req)
        except FileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        except RuntimeError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except Exception as exc:
            raise HTTPException(status_code=500, detail=str(exc)) from exc

        if res is None:
            raise HTTPException(status_code=409, detail="Cancelled or preempted")
        meta, wav_bytes = res
        return Response(
            content=encode_binary_frame(meta, wav_bytes),
            media_type="application/octet-stream",
        )

    @app.post("/cancel", dependencies=[Depends(require_auth)])
    def cancel(req: CancelRequest) -> dict[str, bool]:
        return {"cancelled": engine.cancel(req.requestId)}

    @app.post("/shutdown", dependencies=[Depends(require_auth)])
    def shutdown() -> dict[str, bool]:
        threading.Timer(0.05, lambda: os._exit(0)).start()
        return {"shuttingDown": True}

    return app


def pick_ephemeral_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def main() -> None:
    parser = argparse.ArgumentParser(description="SFM Local Speech Sidecar")
    parser.add_argument("--voices-dir", required=True)
    parser.add_argument("--parent-pid", type=int, default=0)
    parser.add_argument("--port", type=int, default=0)
    args = parser.parse_args()

    token = os.environ.get("SFM_TTS_TOKEN", "").strip()
    if len(token) < 16:
        print("SFM_TTS_TOKEN env var is missing or too short", file=sys.stderr, flush=True)
        sys.exit(2)

    shutdown_ev = threading.Event()
    start_parent_watchdog(args.parent_pid, shutdown_ev)

    engine = LocalSpeechEngine(Path(args.voices_dir))
    port = args.port if args.port > 0 else pick_ephemeral_port()
    app = create_app(engine, token)

    print(
        json.dumps(
            {
                "event": "ready",
                "port": port,
                "pid": os.getpid(),
                "kokoroAvailable": engine.kokoro_available,
            }
        ),
        flush=True,
    )

    uvicorn.run(app, host="127.0.0.1", port=port, log_level="warning", access_log=False)


if __name__ == "__main__":
    main()
