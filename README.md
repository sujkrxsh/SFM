# SFM

**SFM** is a private, local-first desktop radio player for your own music library. It pairs a dual-deck Web Audio player, synced karaoke lyrics, and an ambient album-art WebGL stage with an optional, Bring-Your-Own (BYO) local AI radio host and on-demand local text-to-speech.

Everything runs on your machine. Your music folders stay strictly read-only, no telemetry or library metadata ever leaves your computer, and zero AI models or voice weights are bundled into the installer.

---

## Highlights

- **3D Reactive Waveform Orb & Ambient Stage:** Live WebGL album-artwork backdrop with an interactive 3D DJ orb that reacts in real time to host speech, plus smooth playback controls and synchronized lyrics/captions.
- **Bring-Your-Own Local AI Curator (`.gguf`):** Drag and drop any local instruction-tuned `.gguf` model (Gemma, Qwen, Llama, Mistral, Phi, etc.). SFM validates the file header, copies it into its managed local directory (`%APPDATA%\SFM\models\`), and runs an ephemeral out-of-process worker (`node-llama-cpp`) that exits immediately after curating — returning to **0 MB idle LLM VRAM/RAM**.
- **22 On-Demand Upstream Voices + Custom Local Voice Import:** Choose from 22 curated female & male voices (14 Kokoro-82M ONNX + 8 Kyutai Pocket TTS) downloaded straight from their official upstream repositories **only when you click Download**, or drag and drop your own `.wav`, `.safetensors`, `.onnx`+`.bin`, or `.zip` voice packs.
- **Apple Music-Style Animated Artwork:** Attach local `.mp4`/`.webm`/`.mov`/`.webp`/`.gif` motion covers or search Apple Music's public catalog on demand from the Now Playing or Album Detail view. Cached motion covers loop smoothly from `%APPDATA%\SFM\animated-artwork\` without touching your music folders.
- **Full-Window Albums & Tracks Library + Mini-Player Dock:** Browse your local collection in full-window **Albums** and **Tracks** views with an always-accessible floating **Mini-Player Dock**, live recursive folder watching, and instant **Smart Artist Mixes**.
- **Music-Only Mode:** Skip both the LLM and TTS setup entirely to use SFM as a clean, zero-AI local desktop music player with deterministic rotation, crossfading, and synced Enhanced LRC karaoke lyrics.
- **100% Local-First Privacy:** Zero cloud AI keys, zero analytics, zero runtime network calls during normal playback.

---

## Quick Start (Windows Installer)

1. **Install SFM**
   - Download `SFM-Setup-1.0.0-win-x64.exe` (and verify its hash against `SHA256SUMS.txt`) from the [GitHub Releases](../../releases) page.
   - *Note on Windows SmartScreen:* Because SFM is an unsigned open-source release, Windows Defender SmartScreen may display *"Windows protected your PC."* Click **More info → Run anyway** after verifying the SHA-256 checksum.
   - Launch SFM and select one or more local music folders (read-only).

2. **Add a Local `.gguf` Curator Model *(Optional)***
   - Drag and drop any local `.gguf` instruction model into Stage 2 of Onboarding or **Settings → AI Curator**.
   - **Recommended hardware sizing:**
     - **Compact (`~1–2 GB` GGUF, 4–6 GB RAM/VRAM):** e.g., `Q4_K_M` 1B–3B instruction models (fast CPU or integrated GPU).
     - **Standard (`~2.5–5 GB` GGUF, 8 GB VRAM / 16 GB RAM):** e.g., Gemma 4 E4B or Qwen 3.5 4B `Q4_K_M` (best balance of speed and natural FM banter).
     - **Large (`~6 GB+` GGUF, 12 GB+ VRAM):** e.g., 7B–9B+ instruction models for richer curation notes.
   - Skip this step anytime to run in **Music-Only Mode**.

3. **Enable Local Host Voice *(Optional)***
   - Music playback, AI curation, and on-screen host captions work out of the box with no Python installation.
   - To enable spoken local TTS, install **Python 3.10+** and set up the sidecar dependencies (`pip install -r sidecar/requirements.txt` inside a local virtualenv or `SFM_PYTHON_PATH`), then click **Download** on any curated voice in Onboarding or **Settings → Host Voice** (or import your own local voice file).
   - Press **`F1`** or click **`?`** in the title bar anytime for the built-in Model Guide, Voice Guide, Troubleshooting, and Keyboard Shortcuts.

---

## Building from Source

### Prerequisites
- **Node.js 22+** and **npm**
- **Python 3.10+** *(optional, for local TTS sidecar development & tests)*
- Windows x64 (primary target; Electron 35 + native `better-sqlite3` & `node-llama-cpp`)

### Setup & Run

```bash
# 1. Install Node dependencies
npm install

# 2. (Optional) Create the local Python virtualenv for the TTS sidecar
python -m venv sidecar/.venv
# Windows PowerShell:
& "sidecar\.venv\Scripts\python.exe" -m pip install -r sidecar/requirements.txt

# 3. Run typecheck and unit tests
npm run typecheck
npm test

# (Optional) Run Python sidecar tests
& "sidecar\.venv\Scripts\python.exe" -m unittest discover -s sidecar -p "test_sidecar.py" -v

# 4. Start SFM locally
npm run start
```

### Packaging (Windows x64)

```bash
# Unpacked packaged build + automated packaged Windows smoke test
npm run dist:dir
npm run smoke:phase5

# Final NSIS Windows installer (outputs to release/SFM-Setup-1.0.0-win-x64.exe)
npm run dist:win
```

---

## Privacy & Security Architecture

- **Strictly Read-Only Music Library:** SFM scans only canonical user-approved music folders, rejects symlink escapes outside approved roots, revalidates canonical paths before every read, and never writes tags, covers, or cache files into your music directories.
- **Process Separation & Sandboxed Renderer:** The renderer runs with `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, and a locked-down CSP. All privileged file, SQLite, and process operations live behind narrow, runtime-validated IPC bridges in Electron Main.
- **0 MB Idle LLM VRAM:** `node-llama-cpp` executes inside an ephemeral Electron `utilityProcess` that disposes its context and exits immediately after planning.
- **Loopback-Only Voice Sidecar:** The Python TTS sidecar binds strictly to `127.0.0.1` on an ephemeral port with a per-launch random bearer secret that is never exposed to the renderer.
- **Zero Hidden Network Activity:** Normal startup, library indexing, playback, and automated smoke tests make **zero external network requests**. Outbound fetches occur strictly on explicit user clicks (downloading an upstream voice or searching Apple Music for animated album artwork).

See [SECURITY.md](SECURITY.md) and [ARCHITECTURE.md](ARCHITECTURE.md) for full details.

---

## Licenses & Third-Party Notices

SFM is released under the [MIT License](LICENSE).

Optional upstream runtimes and models downloaded or imported by the user remain subject to their respective upstream licenses:
- **Kokoro-82M ONNX** (`kokoro-onnx` / Hexgrad Kokoro-82M) — Apache 2.0 License
- **Kyutai Pocket TTS** — Kyutai / Hugging Face upstream voice preset terms
- **Electron & Chromium** — MIT / BSD-style open-source licenses
- **`node-llama-cpp` & `llama.cpp`** — MIT License
- **User-Imported `.gguf` Models** — Governed by the license of the specific model you choose to import
