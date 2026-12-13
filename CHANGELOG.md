# Changelog

All notable changes to **SFM** are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.0] - 2026-12-13

### Added
- **Local-First Dual-Deck Web Audio Engine:** Equal-power crossfading, zero-gap deck pre-buffering, peak safety ceiling limiter, `-14 dB` voice ducking with vocal-pocket EQ, optional Warm Studio Mic chain, and native Windows Media Session / thumbnail toolbar controls.
- **Synced & Enhanced LRC Karaoke Lyrics:** Word-by-word luminous progress fill, spring-damped scrolling with manual scroll yield, breathing instrumental interlude indicators, and embedded + sibling `.lrc` support.
- **Ambient WebGL Stage & 3D Waveform Orb:** Album-cover palette extraction, GPU-yielding ambient WebGL backdrop with automatic CSS fallback, and voice-reactive 3D DJ orb.
- **Bring-Your-Own Local LLM Director (`.gguf`):** Ephemeral out-of-process `node-llama-cpp` worker (`0 MB` idle VRAM/RAM), GBNF-constrained JSON generation, SQLite curated block bank for instant `< 20 ms` DJ shifts, Smart Artist Mixes, show memory, and ground-truth script-to-track verification with schema-leak and gibberish guards.
- **On-Demand Local TTS + Custom Voice Import:** 22 curated female & male voices (14 Kokoro-82M ONNX + 8 Kyutai Pocket TTS) downloaded strictly on explicit user click from official upstream sources, alongside sandbox-safe drag-and-drop / browse import for local `.wav`, `.safetensors`, `.onnx`+`.bin`, and `.zip` voice packs.
- **Apple Music-Style Animated Artwork:** Cached local motion covers (`sfm-media://animated-art/` with HTTP `206` Range streaming) supporting both local animated files and user-triggered Apple Music catalog search with resolution/codec/file-size selection and pure-Node fMP4 downloading.
- **Full-Window Library Views & Mini-Player Dock:** Dedicated **Albums** and **Tracks** full-window views, Album Detail hero view, live recursive `chokidar` folder watcher, and floating Mini-Player Dock.
- **Music-Only Mode & Built-In Help (`F1`):** Full local music player experience without installing any AI models or Python dependencies, plus an in-app Model Guide, Voice Guide, Troubleshooting, and Keyboard Shortcuts modal.
- **Hardened Packaging & Smoke Verification:** Zero bundled models (`zeroModelsBundled: true`), zero unsolicited external network requests (`externalRequests: []`), sandboxed renderer, and automated packaged Windows smoke validation.
