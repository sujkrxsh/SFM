# Brag Plan: SFM v1.0.0

## What is this app?
SFM is a local-first AI radio station and lossless music player for your own library—combining a 3D WebGL waveform orb, BYO local `.gguf` curation, 22 on-demand local voices (or your own), and Apple Music-style offline animated artwork with zero telemetry and 0 MB idle LLM VRAM.

## The angle
Quiet flagship hardware-grade restraint. Show the real desktop product running live at 60fps against an obsidian Noctis canvas—no SaaS hype, no synthetic mockups, no cloud strings attached—culminating in three verifiable engineering receipts (`0 MB`, `0`, `100%`) and candid transparency about Electron v1 paving the way for the native Rust v2 overhaul.

## Hook (first 4 seconds)
Pure `#07080B` obsidian. The real pulsing 3D WebGL Waveform Orb fades in dead-center from the startup splash (`0:00`), breathing smoothly on the `112 BPM` pulse. At `1.2s`, minimal lower-third copy settles cleanly: *"Your library. On air."*

## Key moments (the middle)
- **Hero DJ Stage (`0:04–0:11`):** Real `1280×800` live playback of *Midnight Telemetry* by Nova Pulse with drifting WebGL `WarpedBackdrop`, 3D Waveform Orb, and Enhanced LRC word-synced karaoke lyrics.
- **Local AI Host & Voices (`0:11–0:18`):** Subtle push onto the Orb + speech lane, cutting on the `112 BPM` bar into the frosted-glass Settings Flyout cycling the sliding `All | Female | Male | Custom` pill across 22 curated voices (`Kokoro-82M` / `Pocket TTS`) + custom `.wav`/`.safetensors`/`.zip` import.
- **Living Covers (`0:18–0:24`):** Liquid Glass Animated Artwork modal showcasing exact `1080×1080` resolution, `H.264` codec, and exact MB file-size badges, cutting cleanly back to the glowing stage cover.
- **Full Library & Music-Only (`0:24–0:31`):** Real `ModeSwitcher` transition from **Albums** (5×2 vivid cover grid + Mini-Player Dock) into **Tracks** (live equalizer bars + active Like heart).
- **Engineering Receipts (`0:31–0:36`):** Full-frame Swiss typographic 3-column spec card (`0 MB Idle LLM VRAM` · `0 Bundled Models or Telemetry` · `100% Local & Read-Only Library`).

## Outro / punchline (`0:36–0:40`)
Official SFM square emblem (`build/icon.svg`) fades in dead-center above **`SFM`**, `v1.0.0 · Free & Open Source for Windows`, and a candid footer: *"Built in Electron as v1. Native Rust overhaul next."* Clean 1.5s final hold.

## User flow worth showing
Launch pulsing-orb radio startup → live DJ stage playback with synced lyrics → customize local AI voice / animated album cover → browse full Albums & Tracks library with Music-Only control. (All captured live from packaged `SFM.exe` using fictional demo tracks — zero PII.)

## Tone
- Preset: `polished`
- Creative direction: Noctis flagship hardware/product film (Apple / Linear / Raycast restraint, strictly Anti-AI-Slop)
- Interpretation: Exponential ease-out motion (`cubic-bezier(0.23, 1, 0.32, 1)`), whisper-thin `1px` frames, generous obsidian negative space, 3–6 word captions, zero bounces/glitches/neon clutter.

## Format: `landscape` — 1920×1080 @ 60fps (plus optional `vertical` 1080×1920 @ 60fps social cut)
## Duration: 40 seconds (`2400 frames @ 60fps`, explicit duration requested)

## Visual identity (from SFM)
- Background: `#07080B` to `#0E1117` (Noctis obsidian)
- Surface border: `1px solid rgba(255, 255, 255, 0.08)`
- Primary text: `#F5F7FA`
- Muted metadata text: `#A1A8B3`
- Ambient bloom accents: Warm crimson/amber/indigo radial bloom sampled from *Midnight Telemetry* cover art
- Display font: `Montserrat`, `Inter`, `Segoe UI`, sans-serif (`-0.03em` display tracking)
- Mono font: `JetBrains Mono`, `Cascadia Mono`, `Consolas`, monospace

## Audio direction
- Role: Ultra-minimal warm `112 BPM` sub-bass & ambient pulse bed + 3 restrained low-HF-risk CC0 SFX accents from Brag (`impactSoft_medium_001.ogg`, `drop_001.ogg`, `impactBell_heavy_000.ogg`).
- Music: Custom drop-in `video/assets/soundtrack.mp3` when provided, otherwise synthesized `video/assets/default-pulse.wav` (`112 BPM`, D minor 9 ambient sub-bass pulse).
- Music cue guidance: Exact `112 BPM` mathematical grid (`0.5357s` beat, `2.1429s` bar). Major transitions lock to beat/bar grid boundaries (`4.00s`, `11.00s`, `18.00s`, `24.00s`, `31.00s`, `36.00s` aligned with musical phrase hits).
- Restraint rule: No robotic AI voiceover, no tacky EDM, no loud clicks, clean fade into silence on final hold.

## Storyboard (40.0s total = 2400 frames @ 60fps)
1. **Scene 1 — Cold Open (The Signal) — 0:00–0:04 (4.0s):** Real pulsing 3D Waveform Orb centered on `#07080B`. At `1.2s`, minimal lower-third caption: *"Your library. On air."*
2. **Scene 2 — Hero Stage Reveal — 0:04–0:11 (7.0s):** Framed `SFM` DJ Mode stage (`1.00 -> 1.03` slow camera drift) playing *Midnight Telemetry* with live WebGL backdrop and word-synced karaoke lyrics. Top-left mono label: `SFM · LOCAL RADIO`.
3. **Scene 3 — Local AI Host & Voices — 0:11–0:18 (7.0s):** Subtle focus push on Orb + speech area (`11.0–13.14s`), beat-cut into Settings Flyout cycling `All | Female | Male | Custom` across 22 curated voices (`Kokoro-82M` / `Pocket TTS`) + custom import (`13.14–18.0s`). Clean margin caption: *"Local AI host. 22 voices—or your own."*
4. **Scene 4 — Living Covers — 0:18–0:24 (6.0s):** Liquid Glass Animated Artwork modal (`1080×1080`, `H.264`, exact MB) cleanly cutting back to the live glowing stage cover. Clean margin caption: *"Animated artwork. Cached offline."*
5. **Scene 5 — Full Library & Music-Only — 0:24–0:31 (7.0s):** Real `ModeSwitcher` sweep from **Albums** (5×2 grid + Mini-Player Dock) into **Tracks** (equalizer bars + Like heart). Clean margin caption: *"Full library control. Music-only mode included."*
6. **Scene 6 — Engineering Receipts (Swiss Spec Card) — 0:31–0:36 (5.0s):** Full-frame obsidian 3-column typographic reveal (120ms stagger, hairline dividers): `0 MB` (*Idle LLM VRAM*), `0` (*Bundled Models or Telemetry*), `100%` (*Local & Read-Only Library*), bottom mono line: `BYO .gguf · MIT Open Source`.
7. **Scene 7 — Flagship End Card — 0:36–0:40 (4.0s):** Official SFM emblem (`build/icon.svg`) centered above `SFM`, `v1.0.0 · Free & Open Source for Windows`, subtle footer: *"Built in Electron as v1. Native Rust overhaul next."* Clean 1.5s hold to end.
