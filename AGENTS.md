# Workspace Instructions — SFM

These instructions apply to all work in this repository.

## Mission
Build a reliable, local-first desktop radio player. Music playback must remain responsive when indexing, model loading, LLM planning, or TTS generation is slow or unavailable.

## Hard invariants

1. **Library scope:** scan only the canonical user-selected music root(s) and their descendants. Never scan parent folders, sibling folders, drives, or arbitrary locations. Do not follow symlinks outside the selected root. Revalidate canonical paths before opening, updating, or deleting files.
2. **Local-first:** playback, indexing, planning, and speech must work without a cloud AI service. Do not upload filenames, tags, lyrics, audio, voice prompts, or user data.
3. **Playback first:** a chosen seed track starts without waiting for the LLM or TTS. AI features are advisory to the audio engine, never its critical dependency.
4. **Process separation:** Electron renderer handles presentation and user interaction; Electron main owns privileged file/database/process operations; the LLM runs out-of-process; Pocket TTS runs as a supervised local sidecar.
5. **Narrow IPC:** expose named, typed, validated operations through `contextBridge`. Never expose raw `ipcRenderer`, Node APIs, filesystem access, or arbitrary IPC channel names to the renderer.
6. **No unverified guarantees:** do not promise zero RAM, 200 ms speech, gapless playback, native Windows media controls, or exact caption synchronization until measured on supported packaged builds.
7. **Data provenance:** do not overwrite embedded tags with inferred values. Preserve `embedded`, `inferred`, and `user` values separately, with confidence and model/version provenance for inference.
8. **No hidden external dependencies:** no cloud inference, analytics, telemetry, lyric scraping, or remote media resolution unless the product owner explicitly approves a new requirement.
9. **Accessibility is part of done:** keyboard access, visible focus, non-colour-only status, reduced motion, and usable contrast are required.
10. **Test before claiming completion:** run the relevant checks and report exact commands/results. Never say a feature works because code merely compiles.

## Engineering workflow

- Read the relevant specification before changing a subsystem.
- For non-trivial changes, make or update a small implementation plan and identify tests before editing.
- Prefer a narrow vertical slice over broad scaffolding.
- Add tests for bug fixes and edge cases. Test race conditions, cancellation, invalid paths, corrupt media, absent metadata, and process crashes.
- Keep boundaries explicit: UI state is not the source of truth for file paths, database writes, or process lifecycle.
- Use typed contracts and runtime validation at IPC and sidecar boundaries.
- Update the relevant Markdown spec/ADR when a design decision changes.
- Do not introduce dependencies without checking maintenance, native build compatibility, licence, package size, and security posture.

## Architecture defaults

- Electron + React + TypeScript + Vite.
- SQLite local cache; use migrations and transactional writes.
- `music-metadata` or an equivalent maintained parser for embedded tags.
- Web Audio API for dual-deck gain/crossfade/ducking; create each media-element source node once per audio element.
- `node-llama-cpp` in an Electron `utilityProcess` for ephemeral local planning.
- Pocket TTS through a supervised Python service bound to loopback only.
- Keep model choice configurable; do not hard-code a specific GGUF until benchmarked on target hardware.

## Current build priority

1. Validate requirements and target hardware.
2. Build scanner, cache, and pure playback.
3. Prove the audio state machine and interruption behaviour.
4. Build the UI and lyric lane.
5. Integrate TTS.
6. Integrate the ephemeral LLM director.
7. Package, profile, and validate on Windows.

## Required completion report

For each task, report: files changed, behaviour implemented, tests/checks run, results, known limitations, and any spec/ADR updates. Distinguish verified behaviour from assumptions.
