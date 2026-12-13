# Contributing to SFM

Thank you for your interest in contributing to **SFM**!

## Core Invariants

Every pull request must preserve SFM's non-negotiable engineering invariants:

1. **Read-Only Music Library:** Never modify, rename, tag, or write files inside user-selected music folders. Never follow symlinks outside canonical approved roots.
2. **Local-First Privacy:** Playback, indexing, curation, and local speech must work without cloud AI keys or telemetry. Never add hidden background network requests (`externalRequests: []` during startup, playback, and smoke tests).
3. **Zero Bundled Models:** Never commit or package `.gguf`, `.onnx`, `.safetensors`, `.bin`, `.pt`, `.pth`, or voice weights into the repository or installer (`zeroModelsBundled: true`).
4. **Playback First:** Starting a track must never block on LLM planning or TTS synthesis.
5. **Process Separation & Narrow IPC:** Keep the renderer sandboxed (`contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`) and expose only typed, runtime-validated operations through `preload`.
6. **Accessibility:** Maintain keyboard navigation, visible focus states, reduced-motion support, and readable contrast.

## Development Workflow

```bash
npm install
npm run typecheck
npm test
```

If you modify `sidecar/tts_server.py`, also run the Python unit tests:

```powershell
& "sidecar\.venv\Scripts\python.exe" -m unittest discover -s sidecar -p "test_sidecar.py" -v
```

Before opening a pull request that affects packaging, IPC, or startup behavior, verify the packaged Windows build and smoke harness:

```bash
npm run dist:dir
npm run smoke:phase5
```

## Pull Request Checklist

- Keep changes focused and well-scoped.
- Add regression tests in `tests/` for bug fixes and edge cases.
- Update relevant Markdown docs (`README.md`, `ARCHITECTURE.md`, `SECURITY.md`) when behavior or contracts change.
- Include exact test commands and results in your PR description.
