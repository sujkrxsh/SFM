# Hyperframes Composition Brief: SFM v1.0.0

## Objective
Render the flagship 40-second 60fps launch film for **SFM v1.0.0** (`1920×1080` landscape master -> `docs/assets/sfm-launch-v1.mp4`, plus `1080×1920` vertical social cut -> `video/out/sfm-launch-v1-vertical.mp4`), showcasing real 60fps desktop captures from packaged `SFM.exe` with strict Anti-AI-Slop visual restraint.

## Output
- Landscape composition: `video/composition/index.html` (`1920×1080`, `60fps`, `40s` = `2400 frames`)
- Vertical composition: `video/composition-vertical/index.html` (`1080×1920`, `60fps`, `40s` = `2400 frames`)
- Master video: `docs/assets/sfm-launch-v1.mp4` (H.264 `yuv420p`, `+faststart`, frame-0 poster baked cleanly)
- Vertical video: `video/out/sfm-launch-v1-vertical.mp4`

## Grounded Copy (Verbatim / Verified Against SFM Repo)
- `"Your library. On air."`
- `"SFM · LOCAL RADIO"`
- `"Local AI host. 22 voices—or your own."`
- `"Animated artwork. Cached offline."`
- `"Full library control. Music-only mode included."`
- `"0 MB"` / `"Idle LLM VRAM"`
- `"0"` / `"Bundled Models or Telemetry"`
- `"100%"` / `"Local & Read-Only Library"`
- `"BYO .gguf · MIT Open Source"`
- `"SFM"` / `"v1.0.0 · Free & Open Source for Windows"`
- `"Built in Electron as v1. Native Rust overhaul next."`

## Non-Negotiable Motion & Design Constraints
- Palette: `#07080B`–`#0E1117` obsidian, `1px solid rgba(255,255,255,0.08)` frames, warm cover-sampled radial ambient bloom.
- Typography: Clean geometric sans (`Montserrat`, `Inter`, `Segoe UI`) with `-0.03em` display tracking + monospace (`JetBrains Mono`, `Cascadia Mono`, `Consolas`) for technical labels.
- Easing: Exclusively exponential ease-out (`cubic-bezier(0.23, 1, 0.32, 1)`) and subtle `1.00 -> 1.03` slow camera drift on framed app shots. Zero bounces, zero 3D card flips, zero neon grids, zero glitch effects.
- Captions sit strictly inside clean obsidian margin bands (never colliding with focal app UI) with high WCAG AA/AAA contrast (`>= 7:1` for primary copy, `>= 4.5:1` for muted mono captions).
- Vertical safe-zone compliance: all readable elements stay between `13%–80%` height (`y: 250–1536`) and clear of right-hand social overlays.
- Audio: `112 BPM` bed (`assets/audio/soundtrack.mp3` if provided, else `assets/audio/default-pulse.wav`) + 3 subtle CC0 SFX (`impactSoft_medium_001.ogg`, `drop_001.ogg`, `impactBell_heavy_000.ogg`).
