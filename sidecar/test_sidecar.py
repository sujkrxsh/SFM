"""
SFM Local Speech Sidecar verification suite (22-voice female & male roster):
- 401 unauthorized checks (missing / wrong bearer token)
- Strict 22-voice allowlist & 422 rejection of unlisted / path-traversal IDs on /provision, /select-voice, /synthesize
- Switching across Pocket female (azelma), Pocket male (marius/javert/jean), Kokoro female blend (velvet_blend),
  and Kokoro male blend (midnight_blend)
- Lazy PyTorch guarantee (`torchLoaded: False` in Kokoro-only mode)
- Exact sample-count cue timing math + punctuation-aware pauses + 24 kHz mono PCM16 WAV binary framing
- Single-flight serialization & automatic preemption
"""

from __future__ import annotations

import io
import json
import shutil
import struct
import sys
import tempfile
import threading
import time
import unittest
import wave
from pathlib import Path

import numpy as np
from fastapi.testclient import TestClient

from tts_server import (
    ALLOWED_VOICE_IDS,
    ALLOWED_VOICE_SPECS,
    LocalSpeechEngine,
    apply_boundary_fade,
    compute_inter_phrase_pause_ms,
    create_app,
)

TOKEN = "test-secret-token-for-sfm-sidecar-verification-0123456789"
AUTH = {"Authorization": f"Bearer {TOKEN}"}


class FakeStreamingModel:
    def __init__(self, chunk_delay_sec: float = 0.0) -> None:
        self.sample_rate = 24000
        self.temp = 0.66
        self.chunk_delay_sec = chunk_delay_sec
        self.active_concurrency = 0
        self.max_concurrency = 0
        self.loaded_paths: list[str] = []
        self._guard = threading.Lock()

    def get_state_for_audio_prompt(self, path: str) -> dict:
        self.loaded_paths.append(path)
        return {"loaded_from": path}

    def generate_audio_stream(self, _voice_state, text: str, stop: threading.Event | None = None):
        with self._guard:
            self.active_concurrency += 1
            self.max_concurrency = max(self.max_concurrency, self.active_concurrency)
        try:
            chunks = 20 if "LONG_STREAM" in text else 5
            for _ in range(chunks):
                if stop is not None and stop.is_set():
                    return
                if self.chunk_delay_sec > 0:
                    time.sleep(self.chunk_delay_sec)
                if stop is not None and stop.is_set():
                    return
                yield np.zeros(2400, dtype=np.float32)
        finally:
            with self._guard:
                self.active_concurrency -= 1


class FakeKokoroModel:
    def __init__(self) -> None:
        self.calls: list[dict] = []
        self._styles = {
            "af_heart": np.array([1.0, 0.0, 0.5, 0.0], dtype=np.float32),
            "af_nicole": np.array([0.0, 1.0, 0.5, 1.0], dtype=np.float32),
            "af_bella": np.array([0.4, 0.6, 0.2, 0.8], dtype=np.float32),
            "af_sky": np.array([0.2, 0.8, 0.4, 0.6], dtype=np.float32),
            "bf_emma": np.array([0.5, 0.5, 0.5, 0.5], dtype=np.float32),
            "bf_isabella": np.array([0.6, 0.4, 0.6, 0.4], dtype=np.float32),
            "am_michael": np.array([1.0, 0.0, 0.2, 0.8], dtype=np.float32),
            "am_onyx": np.array([0.0, 1.0, 0.8, 0.2], dtype=np.float32),
            "am_fenrir": np.array([0.8, 0.2, 0.9, 0.1], dtype=np.float32),
            "am_echo": np.array([0.3, 0.7, 0.3, 0.7], dtype=np.float32),
            "bm_george": np.array([0.7, 0.3, 0.4, 0.6], dtype=np.float32),
            "bm_daniel": np.array([0.4, 0.6, 0.7, 0.3], dtype=np.float32),
        }

    def get_voice_style(self, name: str) -> np.ndarray:
        if name not in self._styles:
            raise KeyError(f"Unknown Kokoro style: {name}")
        return self._styles[name]

    def create(self, text: str, voice, speed: float = 1.0, lang: str = "en-us", trim: bool = True):
        self.calls.append(
            {
                "text": text,
                "voice": np.asarray(voice, dtype=np.float32),
                "speed": speed,
                "lang": lang,
            }
        )
        return np.zeros(12000, dtype=np.float32), 24000


def parse_frame(raw: bytes) -> tuple[dict, bytes]:
    (meta_len,) = struct.unpack(">I", raw[:4])
    meta = json.loads(raw[4 : 4 + meta_len].decode("utf-8"))
    wav = raw[4 + meta_len :]
    return meta, wav


class SidecarUnitTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="sfm-py-test-"))
        for preset in ("azelma", "alba", "marius", "javert", "jean"):
            (self.tmp / f"{preset}.safetensors").write_bytes(
                b"\x02\x00\x00\x00\x00\x00\x00\x00{}" + b"\x00" * 64
            )
        kokoro_dir = self.tmp / "kokoro"
        kokoro_dir.mkdir(parents=True, exist_ok=True)
        (kokoro_dir / "kokoro-v1.0.onnx").write_bytes(b"ONNX" + b"\x00" * 2048)
        (kokoro_dir / "voices-v1.0.bin").write_bytes(b"VBIN" + b"\x00" * 2048)

        self.engine = LocalSpeechEngine(self.tmp)
        self.fake_pocket = FakeStreamingModel()
        self.fake_kokoro = FakeKokoroModel()
        self.engine.pocket_model = self.fake_pocket
        self.engine.kokoro_model = self.fake_kokoro
        self.engine.kokoro_available = True
        self.engine.select_voice("pocket:azelma", "relaxed")
        self.app = create_app(self.engine, TOKEN)
        self.client = TestClient(self.app)

    def tearDown(self) -> None:
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_22_voice_allowlist_counts_and_422_rejection(self) -> None:
        self.assertEqual(len(ALLOWED_VOICE_IDS), 22)
        female_count = sum(1 for s in ALLOWED_VOICE_SPECS.values() if s.gender == "female")
        male_count = sum(1 for s in ALLOWED_VOICE_SPECS.values() if s.gender == "male")
        self.assertEqual(female_count, 12)
        self.assertEqual(male_count, 10)

        for bad_id in ("pocket:unlisted", "kokoro:../evil", "../outside.wav", ""):
            r_sel = self.client.post(
                "/select-voice",
                headers=AUTH,
                json={"voiceProfileId": bad_id, "pace": "relaxed"},
            )
            self.assertEqual(r_sel.status_code, 422)

            r_prov = self.client.post(
                "/provision",
                headers=AUTH,
                json={"voiceProfileId": bad_id},
            )
            self.assertEqual(r_prov.status_code, 422)

            r_syn = self.client.post(
                "/synthesize",
                headers=AUTH,
                json={"requestId": "bad-1", "phrases": ["Hello."], "voiceProfileId": bad_id},
            )
            self.assertEqual(r_syn.status_code, 422)

    def test_auth_401_rejected(self) -> None:
        self.assertEqual(self.client.get("/health").status_code, 401)
        self.assertEqual(
            self.client.get("/health", headers={"Authorization": "Bearer wrong"}).status_code, 401
        )
        self.assertEqual(self.client.get("/health", headers=AUTH).status_code, 200)

    def test_switch_pocket_female_male_and_kokoro_blends(self) -> None:
        # 1. Switch through all 3 Pocket male presets (marius, javert, jean)
        for male_id in ("pocket:marius", "pocket:javert", "pocket:jean"):
            res = self.client.post(
                "/select-voice",
                headers=AUTH,
                json={"voiceProfileId": male_id, "pace": "normal"},
            )
            self.assertEqual(res.status_code, 200)
            body = res.json()
            self.assertTrue(body["voiceReady"])
            self.assertEqual(body["activeVoiceId"], male_id)
            self.assertEqual(body["activeEngine"], "pocket")

        # 2. Switch to Kokoro female velvet_blend (60% af_heart + 40% af_nicole @ 0.91x)
        r_velvet = self.client.post(
            "/synthesize",
            headers=AUTH,
            json={
                "requestId": "req-velvet",
                "phrases": ["Midnight velvet on SFM."],
                "voiceProfileId": "kokoro:velvet_blend",
                "pace": "relaxed",
            },
        )
        self.assertEqual(r_velvet.status_code, 200)
        velvet_call = self.fake_kokoro.calls[-1]
        self.assertAlmostEqual(velvet_call["speed"], 0.91, places=2)
        expected_velvet = (
            0.60 * self.fake_kokoro.get_voice_style("af_heart")
            + 0.40 * self.fake_kokoro.get_voice_style("af_nicole")
        )
        np.testing.assert_allclose(velvet_call["voice"], expected_velvet, atol=1e-5)

        # 3. Switch to Kokoro male midnight_blend (55% am_michael + 45% am_onyx @ 0.91x)
        r_midnight = self.client.post(
            "/synthesize",
            headers=AUTH,
            json={
                "requestId": "req-midnight",
                "phrases": ["Late night broadcast on SFM."],
                "voiceProfileId": "kokoro:midnight_blend",
                "pace": "relaxed",
            },
        )
        self.assertEqual(r_midnight.status_code, 200)
        midnight_call = self.fake_kokoro.calls[-1]
        self.assertAlmostEqual(midnight_call["speed"], 0.91, places=2)
        expected_midnight = (
            0.55 * self.fake_kokoro.get_voice_style("am_michael")
            + 0.45 * self.fake_kokoro.get_voice_style("am_onyx")
        )
        np.testing.assert_allclose(midnight_call["voice"], expected_midnight, atol=1e-5)

    def test_kokoro_only_mode_keeps_torch_unloaded(self) -> None:
        # Fresh Kokoro-only engine never imports torch
        kokoro_only = LocalSpeechEngine(self.tmp)
        kokoro_only.kokoro_model = FakeKokoroModel()
        kokoro_only.kokoro_available = True
        health = kokoro_only.select_voice("kokoro:midnight_blend", "relaxed")
        self.assertTrue(health["voiceReady"])
        self.assertEqual(health["activeEngine"], "kokoro")
        self.assertEqual(health["torchLoaded"], "torch" in sys.modules)
        self.assertFalse(health["torchLoaded"])

    def test_custom_imported_voices_and_containment_guard(self) -> None:
        # Register a valid custom Pocket .wav voice inside voices_dir/custom/
        custom_dir = self.tmp / "custom" / "custom_warm_host"
        custom_dir.mkdir(parents=True, exist_ok=True)
        wav_path = custom_dir / "voice.wav"
        wav_path.write_bytes(b"RIFF\x24\x00\x00\x00WAVE" + b"\x00" * 64)

        # Also register a malicious entry attempting path escape outside voices_dir
        registry = {
            "version": 1,
            "voices": [
                {
                    "id": "custom:warm_host",
                    "displayName": "Warm Host",
                    "engine": "pocket",
                    "format": "wav",
                    "relativePrimaryPath": "custom/custom_warm_host/voice.wav",
                },
                {
                    "id": "custom:escape_attempt",
                    "displayName": "Escape",
                    "engine": "pocket",
                    "format": "wav",
                    "relativePrimaryPath": "../../outside.wav",
                },
            ],
        }
        (self.tmp / "custom" / "registry.json").write_text(
            json.dumps(registry), encoding="utf-8"
        )

        # Valid custom voice selects and synthesizes cleanly
        r_ok = self.client.post(
            "/select-voice",
            headers=AUTH,
            json={"voiceProfileId": "custom:warm_host", "pace": "relaxed"},
        )
        self.assertEqual(r_ok.status_code, 200)
        self.assertEqual(r_ok.json()["activeVoiceId"], "custom:warm_host")
        self.assertTrue(r_ok.json()["voiceReady"])

        r_syn = self.client.post(
            "/synthesize",
            headers=AUTH,
            json={
                "requestId": "req-custom-1",
                "phrases": ["Custom host live on SFM."],
                "voiceProfileId": "custom:warm_host",
            },
        )
        self.assertEqual(r_syn.status_code, 200)

        # Unregistered custom:* ID returns 422
        r_unreg = self.client.post(
            "/select-voice",
            headers=AUTH,
            json={"voiceProfileId": "custom:not_registered", "pace": "relaxed"},
        )
        self.assertEqual(r_unreg.status_code, 422)

        # Registry entry escaping voices_dir returns 422
        r_escape = self.client.post(
            "/select-voice",
            headers=AUTH,
            json={"voiceProfileId": "custom:escape_attempt", "pace": "relaxed"},
        )
        self.assertEqual(r_escape.status_code, 422)

        # /provision rejects custom:* IDs (curated 22 only)
        r_prov_custom = self.client.post(
            "/provision",
            headers=AUTH,
            json={"voiceProfileId": "custom:warm_host"},
        )
        self.assertEqual(r_prov_custom.status_code, 422)

    def test_exact_sample_count_cues_and_binary_frame(self) -> None:
        res = self.client.post(
            "/synthesize",
            headers=AUTH,
            json={"requestId": "req-42", "phrases": ["First line.", "Second line."]},
        )
        self.assertEqual(res.status_code, 200)
        meta, wav_bytes = parse_frame(res.content)
        self.assertEqual(meta["requestId"], "req-42")
        self.assertEqual(meta["cues"][0], {"startMs": 0, "endMs": 500, "text": "First line."})

        with wave.open(io.BytesIO(wav_bytes), "rb") as wf:
            self.assertEqual(wf.getnchannels(), 1)
            self.assertEqual(wf.getframerate(), 24000)

    def test_punctuation_pauses_and_fade(self) -> None:
        self.assertEqual(compute_inter_phrase_pause_ms("Wait...", jitter_ms=0), 270)
        self.assertEqual(compute_inter_phrase_pause_ms("Done.", jitter_ms=0), 190)
        self.assertEqual(compute_inter_phrase_pause_ms("Hey,", jitter_ms=0), 95)
        faded = apply_boundary_fade(np.ones(2400, dtype=np.float32), 24000, fade_ms=6.0)
        self.assertAlmostEqual(float(faded[0]), 0.0, places=5)
        self.assertAlmostEqual(float(faded[-1]), 0.0, places=5)

    def test_single_flight_and_preemption(self) -> None:
        self.fake_pocket.chunk_delay_sec = 0.03
        results: dict[str, int] = {}

        def run_req(req_id: str, phrase: str) -> None:
            r = self.client.post(
                "/synthesize",
                headers=AUTH,
                json={"requestId": req_id, "phrases": [phrase]},
            )
            results[req_id] = r.status_code

        t1 = threading.Thread(target=run_req, args=("old-req", "LONG_STREAM first"))
        t1.start()
        time.sleep(0.08)
        t2 = threading.Thread(target=run_req, args=("new-req", "Quick second"))
        t2.start()
        t1.join(timeout=5)
        t2.join(timeout=5)

        self.assertEqual(self.fake_pocket.max_concurrency, 1)
        self.assertEqual(results.get("old-req"), 409)
        self.assertEqual(results.get("new-req"), 200)


if __name__ == "__main__":
    unittest.main(verbosity=2)
