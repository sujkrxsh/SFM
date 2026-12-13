# Security & Privacy Requirements

## Threat model

The app reads user-selected files, parses media metadata/artwork, runs native Electron code, launches a local Python service, and loads a local model. Risks include path traversal, malicious/corrupt media, renderer-to-main privilege escalation, local port abuse, dependency supply-chain issues, model file substitution, and accidental leakage of personal filenames/voice assets.

## Electron hardening

- Keep `nodeIntegration: false` in renderer.
- Keep `contextIsolation: true` and renderer sandboxing enabled.
- Expose only explicit functions via `contextBridge`.
- Validate every IPC sender/frame and every payload.
- Restrict navigation and new-window creation.
- Use a restrictive Content Security Policy.
- Do not expose raw IPC objects or arbitrary `shell.openExternal` calls.
- Use secure/custom local protocols where appropriate; review Electron guidance for local resource loading.
- Keep Electron current within a tested release line.

## Filesystem security

- Resolve the root once, then revalidate before access.
- Reject absolute paths and `..` in renderer-provided relative paths.
- Canonicalize resolved candidates and verify they remain inside root.
- Do not follow symlinks/reparse points in MVP.
- Treat media metadata, artwork, file names, and `.lrc` content as untrusted input.
- Never evaluate metadata or lyrics as HTML without strict escaping/sanitization.

## Sidecar security

- Bind only to loopback, not `0.0.0.0`.
- Use a random per-launch secret, not a hard-coded token.
- Keep token out of renderer and logs.
- Validate content type, request size, voice profile, request ID, and text length.
- Do not accept arbitrary input paths, command strings, or model paths from renderer requests.
- Use an ephemeral port/handshake to avoid predictable-port collisions.

## Privacy

- No cloud API calls, analytics, telemetry, ads, or automatic data upload in MVP.
- Logs should use track IDs or redacted relative paths where possible.
- Voice prompt/state files, lyrics, and media files are private local data.
- Document database/cache locations and provide a clear way to reset the local index.

## Dependency and model supply chain

- Pin versions and lockfiles for Node and Python.
- Audit direct and transitive dependencies.
- Review native install scripts and binary download sources.
- Verify model/voice asset origin, checksum, licence, and compatibility.
- Do not auto-execute downloaded scripts or model metadata.

## Reporting a Vulnerability

If you discover a security or privacy issue in SFM (such as path traversal, IPC sandbox escape, sidecar exposure, or unintended outbound network activity), please avoid disclosing exploit details publicly until a fix is available. Use GitHub's **Report a vulnerability** (Private Vulnerability Reporting) on the repository's Security tab, or open a minimal report noting affected version, reproduction steps, and impact.

