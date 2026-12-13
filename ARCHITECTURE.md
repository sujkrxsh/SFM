# Architecture & Process Boundaries

## 1. Logical architecture

```text
React Renderer (sandboxed, no file://, no Node)
  ├─ Onboarding / Setup UI (roots picker + optional AI asset setup)
  ├─ Player UI / queue-library drawer / lyrics / speech captions
  ├─ Web Audio graph: Deck A + Deck B + Voice bus (loads sfm-media://)
  ├─ Media Session adapter
  └─ Typed preload API (contextBridge)
         │ narrow IPC (runtime-validated) + sfm-media:// protocol
Electron Main Process (Job Object + single-instance lock)
  ├─ Native folder picker + approved-roots canonical guard
  ├─ Custom protocol.handle("sfm-media") w/ Range (206) & root revalidation
  ├─ Library scanner + SQLite (WAL) under userData
  ├─ IPC validation/router + frameless window controls
  ├─ Asset setup / checksum verifier (explicit user-initiated only)
  ├─ LLM process supervisor ── UtilityProcess: node-llama-cpp (exits post-plan)
  └─ TTS supervisor ─────────── Local Python FastAPI: Pocket TTS (127.0.0.1:0)
```

## 2. Trust boundaries

- Renderer is not trusted with arbitrary filesystem, raw `file://` access, or process privileges.
- Main process is the only authority for approved-root validation, `sfm-media://` streaming, database mutation, window controls, and child-process lifecycle.
- LLM receives only a pre-filtered slice (max 120 tracks) of compact catalogue fields; it has no filesystem or network APIs.
- TTS receives short text (`<= 180` chars/phrase) and a request ID, not arbitrary filesystem paths or shell commands.
- Sidecar binds `127.0.0.1:0` (ephemeral port via stdout handshake) and authenticates every HTTP request with a per-launch bearer token; the renderer must never call it directly.

## 3. Process ownership

| Resource | Owner | Shutdown / Orphan Prevention |
|---|---|---|
| Window and IPC | Electron main | Single-instance lock; stop accepting work, close window, unregister handlers |
| Media & art protocol | Electron main | Unregister/reject new opens on shutdown; revalidate approved root on every request |
| SQLite connection (`WAL`) | Electron main | Finish/rollback transaction, checkpoint/close database |
| Scanner | Main-process service/worker | Cancel scan; commit completed batches; bump `library_revision` cleanly |
| LLM worker | `UtilityProcess` supervisor | Terminate immediately after plan response; cancel/kill on shutdown + Job Object |
| TTS process | Sidecar supervisor | Warm on launch (max 3 restarts); cancel stream, grace period, kill + parent-PID watchdog + Windows Job Object (`KILL_ON_JOB_CLOSE`) |
| Audio graph | Renderer audio service | Stop sources, cancel scheduled ramps, restore duck gain, disconnect nodes on teardown |

## 4. IPC & protocol contracts

- Define explicit typed channels by capability:
  - `library:choose-roots`, `library:remove-root`, `library:relocate-root`, `library:scan`, `library:search`, `library:reset-index`
  - `setup:status`, `setup:provision-assets` (explicit user-initiated download/export/verification only)
  - `director:plan`, `director:cancel`
  - `tts:status`, `tts:synthesize`, `tts:cancel`
  - `window:minimize`, `window:maximize-toggle`, `window:close`, `window:is-maximized`
  - `app:diagnostics`
- Register `sfm-media://track/<id>` and `sfm-media://art/<hash>` via `protocol.handle()` in main with `Range` (`206`) byte serving and canonical approved-root revalidation on every open.
- Validate payloads with runtime schemas in main, not TypeScript types alone.
- Validate IPC sender frame/origin and reject unexpected frames.
- Do not expose `ipcRenderer.send`, `invoke`, or `on` generically to renderer code.
- Return typed success/error result objects; do not leak stack traces or internal paths in user-facing messages.
- Include monotonic `requestId` and `libraryRevision` checks for planning and speech.

## 5. Startup sequence

1. Acquire `app.requestSingleInstanceLock()`; focus existing window and exit if a second instance starts.
2. Create `userData` directories (`db/`, `cache/art/`, `models/`, `voices/`, `logs/`) and apply SQLite migrations in `WAL` mode.
3. Validate stored `library_roots` without touching unapproved directories. If `library_roots` is empty, launch into minimalist Liquid Glass onboarding (folder selection + optional AI/voice setup or music-only skip). If a previously approved root is missing/moved, prompt non-destructively to relocate or remove it without wiping `playback_history`.
4. Start UI in an operable state; run incremental scan in background without blocking playback controls.
5. Start the local speech sidecar in the background only when the user has imported a local speech model into `%APPDATA%/SFM/voices/`. Confirm readiness through stdout ephemeral-port handshake + authenticated `GET /health`. If no speech model is imported or sidecar fails 3 restarts, fall back gracefully to music-only / captions mode with an actionable error report.
6. Do not load the LLM model on ordinary app startup; spawn `utilityProcess` only when planning is requested.
7. Ensure zero hidden network calls during normal startup/runtime; network downloads happen only when the user explicitly triggers asset setup.

## 6. Shutdown sequence

1. Mark app as shutting down and prevent new jobs.
2. Invalidate active `requestId` values; cancel pending TTS/LLM requests.
3. Fade/stop audio cleanly; close `AudioContext`.
4. Terminate TTS sidecar and any active LLM `utilityProcess` with bounded grace periods (backed by Windows Job Object `KILL_ON_JOB_CLOSE` and parent-PID watchdog).
5. Close SQLite (`WAL` checkpoint/close) after active transactions finish.
6. Record diagnostics for abnormal child exit without logging sensitive content.

## 7. Failure containment

| Failure | Required behaviour |
|---|---|
| SQLite busy/corrupt | Preserve active playback if possible; show recoverable library error; never silently overwrite DB |
| Approved root missing/moved | Keep app operable; prompt user in onboarding/drawer to relocate or remove root without wiping `playback_history` |
| Media file removed or symlink escaped | Reject open in `sfm-media://`, mark unavailable, advance queue safely |
| LLM timeout (15s) / crash / stale revision | Keep current track playing; use deterministic local fallback queue; ensure worker exited |
| TTS unavailable / >3 crashes / missing speech model | Disable speech for session; skip speech; retain music transition and ducking restore; surface actionable recovery hint |
| Renderer reload/crash | Main stops or safely reattaches process jobs; no duplicate audio sources |
| Sidecar port collision | Sidecar binds `127.0.0.1:0` so OS assigns a free ephemeral port reported via stdout handshake |
