<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/sfm-banner-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/sfm-banner-light.svg" />
  <img alt="SFM" src="docs/assets/sfm-banner-dark.svg" width="260" />
</picture>

<p><strong>A local-first AI radio station &amp; lossless music player for your own library.</strong></p>

<p>
  <a href="../../releases/tag/v1.0.0"><img src="https://img.shields.io/badge/release-v1.0.0-0F172A?style=flat-square&labelColor=1E293B&color=3B82F6" alt="Release v1.0.0" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-0F172A?style=flat-square&labelColor=1E293B&color=10B981" alt="MIT License" /></a>
  <img src="https://img.shields.io/badge/platform-Windows%20x64-0F172A?style=flat-square&labelColor=1E293B&color=6366F1" alt="Windows x64" />
  <img src="https://img.shields.io/badge/stack-Electron%2035%20%C2%B7%20React%20%C2%B7%20TypeScript-0F172A?style=flat-square&labelColor=1E293B&color=475569" alt="Electron 35 · React · TypeScript" />
  <img src="https://img.shields.io/badge/privacy-100%25%20Local--First-0F172A?style=flat-square&labelColor=1E293B&color=0EA5E9" alt="100% Local-First" />
  <img src="https://img.shields.io/badge/weights-Zero%20Bundled%20Models-0F172A?style=flat-square&labelColor=1E293B&color=8B5CF6" alt="Zero Bundled Models" />
  <a href="#ai-assisted-development"><img src="https://img.shields.io/badge/workflow-AI--Assisted%20%C2%B7%20Human--Directed-0F172A?style=flat-square&labelColor=1E293B&color=14B8A6" alt="AI-Assisted · Human-Directed" /></a>
</p>

<p>
  <a href="#features">Features</a> &nbsp;&middot;&nbsp;
  <a href="#screenshots">Screenshots</a> &nbsp;&middot;&nbsp;
  <a href="#quick-start">Quick Start</a> &nbsp;&middot;&nbsp;
  <a href="#byo-models">BYO Models</a> &nbsp;&middot;&nbsp;
  <a href="#roadmap">Roadmap</a> &nbsp;&middot;&nbsp;
  <a href="#architecture">Architecture</a> &nbsp;&middot;&nbsp;
  <a href="#build-from-source">Build from Source</a> &nbsp;&middot;&nbsp;
  <a href="#security">Security</a>
</p>

<br />

<img src="docs/assets/hero-dj-stage.png" alt="SFM DJ Mode Stage with ambient WebGL backdrop, glowing 3D Waveform Orb, and synced Enhanced LRC karaoke lyrics" width="100%" />

</div>

---

## Features

SFM turns your existing local audio folders into a responsive, broadcast-grade desktop radio station without cloud APIs, subscriptions, or touching your music files.

| Pillar | What It Does |
| :--- | :--- |
| **Local AI Radio Host (BYO `.gguf`)** | Drag in any local instruction-tuned `.gguf` model (Gemma, Qwen, Llama, Mistral, Phi). SFM curates cohesive 3–10 track sets, Smart Artist Mixes, and mood shifts inside an ephemeral out-of-process `node-llama-cpp` worker that exits back to **0 MB idle VRAM/RAM**. |
| **22 On-Demand Voices + Custom Import** | Choose from 22 curated female and male voices (14 Kokoro-82M ONNX + 8 Kyutai Pocket TTS) downloaded straight from official upstream sources only on explicit click—or import your own `.wav`, `.safetensors`, `.onnx`+`.bin`, or `.zip` voice packs. |
| **Apple Music-Style Animated Artwork** | Attach local `.mp4`/`.webm`/`.mov`/`.webp`/`.gif` motion covers or search Apple Music's public catalog on demand with exact resolution, codec (`H.264`/`HEVC`), and file-size selection. Cached locally in `%APPDATA%\SFM\animated-artwork\` with zero writes to music folders. |
| **Full-Window Library & Music-Only Mode** | Browse your library in full-window **Albums** and **Tracks** views with a persistent **Mini-Player Dock**, live recursive folder watching, and instant seed playback. Skip AI setup completely to run in zero-AI **Music-Only Mode**. |
| **Enhanced Karaoke Lyrics & 3D Waveform Orb** | Dual-deck Web Audio engine with equal-power crossfading, `-14 dB` vocal-pocket ducking, word-by-word Enhanced LRC karaoke fill, spring-damped scrolling, album-reactive WebGL backdrop, and a live 3D voice-reactive DJ orb. |
| **Strict Privacy & Ground-Truth Sync** | Music folders stay strictly read-only with canonical symlink containment. Post-validation script verification and playback target locks guarantee host speech never announces the wrong song and never leaks JSON metadata. |

---

## Screenshots

<table width="100%">
  <tr>
    <td align="center" width="50%">
      <img src="docs/assets/albums-view.png" alt="SFM Albums Grid View with Mini-Player Dock" width="100%" /><br />
      <sub><strong>Albums Grid &amp; Mini-Player Dock</strong> — Full-window cover grid, live search/sort, and persistent bottom playback controls.</sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/assets/tracks-view.png" alt="SFM Tracks Table View with active equalizer and liked state" width="100%" /><br />
      <sub><strong>Tracks Table</strong> — Sortable tracklist with live equalizer bars, liked favorites, and one-click queue insertion.</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="50%">
      <img src="docs/assets/settings-voices.png" alt="SFM Settings Flyout showing 22 curated voices and custom voice import" width="100%" /><br />
      <sub><strong>Host Voice &amp; Station AI</strong> — 22 on-demand Kokoro/Pocket voices, Warm Studio Mic chain, delivery cadence, and custom local voice import.</sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/assets/animated-artwork-modal.png" alt="SFM Animated Artwork Modal with resolution and file-size selection" width="100%" /><br />
      <sub><strong>Animated Artwork</strong> — User-triggered catalog search with resolution/size/codec selection or local video/GIF import, cached offline.</sub>
    </td>
  </tr>
  <tr>
    <td align="center" colspan="2">
      <img src="docs/assets/splash-orb.png" alt="SFM Startup Pulsing-Orb Splash screen preparing radio sets" width="380" /><br />
      <sub><strong>Startup Pulsing-Orb Splash</strong> — Compact 420&times;460 launch window that pre-builds curated sets and morphs seamlessly into the full stage.</sub>
    </td>
  </tr>
</table>

---

## Quick Start

### 1. Download & Verify the Windows Installer

Download `SFM-Setup-1.0.0-win-x64.exe` and `SHA256SUMS.txt` from [GitHub Releases](../../releases/tag/v1.0.0), then verify the checksum in PowerShell:

```powershell
Get-FileHash .\SFM-Setup-1.0.0-win-x64.exe -Algorithm SHA256
Get-Content .\SHA256SUMS.txt
```

> [!NOTE]
> **Windows SmartScreen:** Because SFM is an unsigned open-source build, Windows Defender SmartScreen may show *"Windows protected your PC."* After verifying the SHA-256 hash matches `SHA256SUMS.txt`, select **More info &rarr; Run anyway**.

### 2. Approve Your Local Music Folders

Launch **SFM** and select one or more local music folders (FLAC, MP3, M4A/AAC, OGG, Opus, WAV). SFM indexes embedded metadata, artwork, and `.lrc` lyrics into its own local SQLite cache (`%APPDATA%\SFM\`) while keeping your music folders strictly read-only.

### 3. Play Immediately — or Add Optional Local AI

- **Music-Only Mode (Zero Setup):** Click **Continue** to use SFM immediately as a fast desktop player with crossfading, karaoke lyrics, Albums/Tracks views, and deterministic local radio rotation—no `.gguf` model or Python required.
- **Local AI Curator:** Drag any `.gguf` instruction model into Onboarding or **Settings &rarr; AI Curator** (`F1` opens the built-in Model Guide).
- **Local Host Voice:** Install **Python 3.10+** with `pip install -r sidecar/requirements.txt`, then download any curated voice or import your own local voice file in **Settings &rarr; Host Voice**.

---

## BYO Models

Zero AI weights or voices are shipped in the repository or installer. You stay in complete control of which local models live on your disk.

### Local `.gguf` Curator LLMs

| Hardware Tier | Suggested GGUF Size | Recommended Quantized Families | Typical Plan Latency |
| :--- | :--- | :--- | :--- |
| **Compact** (4–6 GB RAM / iGPU / CPU) | `~1.0 – 2.2 GB` | Qwen 3.5 1.5B–2B, Gemma 4 E2B, Llama 3.2 3B (`Q4_K_M`) | ~2 – 5 s |
| **Standard** (8 GB VRAM / 16 GB RAM) | `~2.5 – 5.5 GB` | Gemma 4 E4B, Qwen 3.5 4B (`Q4_K_M`) | ~2 – 4 s (Vulkan) |
| **Large** (12 GB+ VRAM) | `~6.0 GB+` | 7B–9B+ instruction models (`Q4_K_M` / `Q5_K_M`) | ~3 – 6 s (Vulkan) |

### Local Speech Engines

| Engine / Mode | Assets | Highlights |
| :--- | :--- | :--- |
| **Kokoro-82M ONNX** (14 voices) | Downloaded on click from official `kokoro-onnx` GitHub release | Fast CPU inference (`torch_loaded: false`), low RAM, crisp natural prosody |
| **Kyutai Pocket TTS** (8 voices) | Individual `.safetensors` presets downloaded on click from Hugging Face | Expressive warm radio cadence, voice cloning support |
| **Custom Local Import** | User `.wav`, `.safetensors`, `.onnx`+`.bin`, or `.zip` archive | Sandboxed drag-and-drop import with Zip Slip protection & atomic cache storage |
| **Music-Only / Captions Only** | None | Full audio engine, karaoke lyrics, and on-screen host captions with zero Python setup |

---

## Roadmap

**SFM `v1.0.0` was intentionally built on Electron as a proof of concept** to rapidly iterate on and validate the dual-deck audio engine, 3D Orb/WebGL visual design, and local AI DJ curation experience. With the core product direction proven, two major initiatives guide what comes next:

| Milestone | Scope & Goal |
| :--- | :--- |
| **DJ Mode Queue &amp; Library Revision (`v1.x`)** | Reworking how DJ Mode coordinates live queues, upcoming curated sets, and deep library browsing so moving between autonomous AI radio blocks and direct track/album control is faster, cleaner, and far more flexible. |
| **Native Rust Overhaul (`v2.0`)** | A ground-up native rewrite in **Rust** to eliminate Electron and Chromium's baseline memory overhead, reduce RAM pressure, and leave more system headroom so local LLMs and speech engines run noticeably smoother and faster on consumer hardware. |

---

## Architecture

```mermaid
flowchart LR
  subgraph Renderer["Sandboxed Electron Renderer (React + Web Audio + WebGL)"]
    UI["DJ Stage · Albums · Tracks · Mini-Player"]
    Audio["DualDeckAudioEngine + VoiceBus (-14 dB Ducking)"]
    DirectorUI["BroadcastDirector (Target-Locked Sync)"]
  end

  subgraph Main["Electron Main Process (Typed Preload IPC + sfm-media://)"]
    IPC["Validated IPC & PathGuard (Canonical Containment)"]
    DB["SQLite WAL Cache (%APPDATA%/SFM/)"]
    Media["Range-206 Media & Animated Art Protocol"]
    Music[("User Music Folders (Strictly Read-Only)")]
  end

  subgraph Workers["Isolated Local AI Runtimes (0 MB Idle LLM VRAM)"]
    LLM["Ephemeral utilityProcess (node-llama-cpp · GBNF)"]
    TTS["Loopback FastAPI Sidecar (127.0.0.1 · Ephemeral Token)"]
  end

  UI --> IPC
  DirectorUI --> IPC
  Audio --> Media
  IPC --> DB
  IPC --> Music
  Media --> Music
  Media --> DB
  IPC -- "Spawn & exit after plan" --> LLM
  IPC -- "Bearer-authenticated localhost" --> TTS
```

<a id="security"></a>

### Privacy & Security Guarantees

| Invariant | Enforcement |
| :--- | :--- |
| **Read-Only Music Library** | Only canonical user-approved roots are scanned; symlink escapes are rejected; SFM never writes tags, covers, or caches into music folders. |
| **Sandboxed Renderer** | `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, locked-down CSP, narrow runtime-validated IPC only. |
| **Zero Idle LLM VRAM** | `node-llama-cpp` runs in a short-lived Electron `utilityProcess` that disposes its context and exits immediately after planning. |
| **Zero Background Telemetry** | Startup, scanning, playback, and automated packaged smoke tests verify `externalRequests: []`. Outbound requests happen strictly on explicit user actions (voice download or Apple Music artwork search). |
| **Zero Bundled Weights** | Build scripts and packaged smoke tests enforce `zeroModelsBundled: true` across every release artifact. |

See [SECURITY.md](SECURITY.md) and [ARCHITECTURE.md](ARCHITECTURE.md) for the full threat model and subsystem specs.

---

## AI-Assisted Development

SFM is built using **AI-assisted coding workflows** directed by human architecture, product design, visual review, and strict verification. Every subsystem is governed by explicit security and privacy invariants, backed by automated Vitest and Python sidecar unit tests plus packaged Windows smoke checks (`zeroModelsBundled: true`, `externalRequests: []`, and `0` lingering processes).

---

<details>
<summary><strong>Keyboard Shortcuts</strong></summary>

<br />

| Shortcut | Action |
| :--- | :--- |
| `Space` | Play / Pause |
| `D` | Trigger DJ Shift (instant curated set change) |
| `1` / `2` / `3` | Switch between **DJ Mode**, **Albums**, and **Tracks** |
| `Q` | Toggle **Playing Next & Library** drawer |
| `ArrowLeft` / `ArrowRight` | Seek `-5 s` / `+5 s` (`Shift` + Arrow for Previous / Next track) |
| `ArrowUp` / `ArrowDown` | Volume `+5%` / `-5%` |
| `M` | Toggle Mute |
| `F1` | Open built-in **Model Guide, Voice Guide & Help** |
| `Escape` | Close active modal, flyout, drawer, or dismiss error banner |

</details>

<a id="build-from-source"></a>

<details>
<summary><strong>Building from Source &amp; Running Tests</strong></summary>

<br />

**Prerequisites:** Node.js 22+, npm, Windows x64 (and optional Python 3.10+ for local TTS sidecar development).

```powershell
# 1. Install dependencies
npm install

# 2. (Optional) Set up local Python virtualenv for TTS sidecar
python -m venv sidecar/.venv
& "sidecar\.venv\Scripts\python.exe" -m pip install -r sidecar/requirements.txt

# 3. Typecheck & unit tests
npm run typecheck
npm test
& "sidecar\.venv\Scripts\python.exe" -m unittest discover -s sidecar -p "test_sidecar.py" -v

# 4. Run locally
npm run start

# 5. Package Windows x64 unpacked build + automated packaged smoke test
npm run dist:dir
npm run smoke:phase5

# 6. Build NSIS Windows installer (release/SFM-Setup-1.0.0-win-x64.exe)
npm run dist:win
```

To regenerate the README screenshots locally from a clean synthetic demo library:

```powershell
node scripts/capture-readme-screenshots.mjs
```

</details>

<details>
<summary><strong>Third-Party Licenses &amp; Acknowledgments</strong></summary>

<br />

SFM is open-source software licensed under the [MIT License](LICENSE).

Optional upstream models and runtimes remain governed by their respective licenses:
- **Kokoro-82M ONNX** (`kokoro-onnx` / Hexgrad Kokoro-82M) — Apache 2.0 License
- **Kyutai Pocket TTS** — Kyutai / Hugging Face upstream voice preset terms
- **`node-llama-cpp` &amp; `llama.cpp`** — MIT License
- **Electron &amp; Chromium** — MIT / BSD-style open-source licenses
- **User-Imported `.gguf` Models** — Governed by the license of the specific model you import

</details>
