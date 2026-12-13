import crypto from 'node:crypto';
import type { InitErrorReport, InitSubsystem } from '../../shared/types';

export class ManagedImportError extends Error {
  public readonly code: string;
  public readonly recoveryHint: string;

  constructor(code: string, message: string, recoveryHint: string) {
    super(message);
    this.name = 'ManagedImportError';
    this.code = code;
    this.recoveryHint = recoveryHint;
  }
}

export function buildInitErrorReport(params: {
  subsystem: InitSubsystem;
  code: string;
  title: string;
  message: string;
  recoveryHint: string;
  recoverable?: boolean;
}): InitErrorReport {
  return {
    id: `${params.subsystem}-${params.code}-${crypto.randomBytes(3).toString('hex')}`,
    subsystem: params.subsystem,
    code: params.code,
    title: params.title,
    message: params.message,
    recoveryHint: params.recoveryHint,
    recoverable: params.recoverable ?? true,
    timestamp: new Date().toISOString(),
  };
}

export function classifyFilesystemImportError(
  err: unknown,
  targetLabel: string,
): ManagedImportError {
  if (err instanceof ManagedImportError) {
    return err;
  }
  const nodeErr = err as NodeJS.ErrnoException | undefined;
  const code = nodeErr?.code ?? '';

  if (code === 'ENOENT') {
    return new ManagedImportError(
      'FILE_NOT_FOUND',
      `${targetLabel} could not be found at the selected location.`,
      'Verify the file was not moved, renamed, or on a disconnected drive, then drop or browse for it again.',
    );
  }
  if (code === 'ENOSPC') {
    return new ManagedImportError(
      'INSUFFICIENT_SPACE',
      `Not enough free disk space to copy ${targetLabel} into SFM's local directory.`,
      'Free up disk space on your system drive (or try a smaller quantized model) and try again.',
    );
  }
  if (code === 'EACCES' || code === 'EPERM') {
    return new ManagedImportError(
      'PERMISSION_DENIED',
      `Permission denied while reading or copying ${targetLabel}.`,
      'Make sure the file is not blocked by antivirus or locked by another app, then try again.',
    );
  }
  if (code === 'EISDIR') {
    return new ManagedImportError(
      'IS_DIRECTORY',
      `Folders cannot be dropped directly as a ${targetLabel}.`,
      'Open the folder and drop the specific model file (e.g. .gguf, .safetensors, .wav, or .onnx).',
    );
  }
  if (code === 'EBUSY') {
    return new ManagedImportError(
      'FILE_BUSY',
      `${targetLabel} is currently in use by another process.`,
      'Wait for any download or other AI app using this file to finish, then try again.',
    );
  }
  if (err instanceof Error && err.name === 'AbortError') {
    return new ManagedImportError(
      'COPY_CANCELLED',
      `Copying ${targetLabel} was cancelled.`,
      'Drop or browse for a model whenever you are ready.',
    );
  }

  const rawMsg = err instanceof Error ? err.message : String(err);
  return new ManagedImportError(
    'COPY_FAILED',
    `Could not copy ${targetLabel}: ${rawMsg.slice(0, 180)}`,
    'Check that the file is readable and intact, or open the Help menu for supported formats.',
  );
}

export function classifyDirectorRuntimeError(rawMessage: string): InitErrorReport {
  const lower = rawMessage.toLowerCase();
  if (
    lower.includes('out of memory') ||
    lower.includes('bad_alloc') ||
    lower.includes('vram') ||
    lower.includes('failed to allocate') ||
    lower.includes('mmap')
  ) {
    return buildInitErrorReport({
      subsystem: 'llm',
      code: 'LLM_OUT_OF_MEMORY',
      title: 'LLM ran out of memory',
      message: 'Your imported GGUF model exceeded available RAM/VRAM during startup.',
      recoveryHint:
        'Try a smaller model or lower quantization (e.g. a 2B–4B Q4_K_M GGUF). SFM continues playing music with local fallback curation.',
    });
  }
  if (
    lower.includes('unknown model architecture') ||
    lower.includes('unsupported') ||
    lower.includes('invalid gguf') ||
    lower.includes('failed to load model')
  ) {
    return buildInitErrorReport({
      subsystem: 'llm',
      code: 'LLM_UNSUPPORTED_MODEL',
      title: 'Incompatible GGUF model',
      message: rawMessage.slice(0, 200),
      recoveryHint:
        'Verify the file is a complete standard GGUF instruction model (not a split shard or non-GGUF checkpoint). Open Help for compatible model guidance.',
    });
  }
  if (lower.includes('timed out') || lower.includes('timeout')) {
    return buildInitErrorReport({
      subsystem: 'llm',
      code: 'LLM_TIMEOUT',
      title: 'LLM planning timed out',
      message: 'The local LLM took too long to respond and SFM switched to instant local fallback.',
      recoveryHint:
        'Consider using a smaller Q4_K_M GGUF model if this happens frequently on your hardware.',
    });
  }
  return buildInitErrorReport({
    subsystem: 'llm',
    code: 'LLM_INIT_FAILED',
    title: 'Local LLM encountered an error',
    message: rawMessage.slice(0, 200),
    recoveryHint:
      'Music playback is unaffected. Replace the model in Settings or check Help for troubleshooting tips.',
  });
}

export function classifyTtsRuntimeError(rawMessage: string): InitErrorReport {
  const lower = rawMessage.toLowerCase();
  if (lower.includes('modulenotfounderror') || lower.includes('importerror') || lower.includes('no module named')) {
    const modMatch = /no module named ['"]([^'"]+)['"]/i.exec(rawMessage);
    const missingMod = modMatch ? modMatch[1] : 'required Python packages';
    return buildInitErrorReport({
      subsystem: 'tts',
      code: 'PYTHON_DEPS_MISSING',
      title: 'Speech Python packages missing',
      message: `Local speech engine could not import ${missingMod} in the detected Python environment.`,
      recoveryHint:
        'Install the sidecar requirements (`pip install -r sidecar/requirements.txt` inside `sidecar/.venv`), or enjoy SFM in Music-Only / Captions mode.',
    });
  }
  if (lower.includes('python') && (lower.includes('not found') || lower.includes('enoent'))) {
    return buildInitErrorReport({
      subsystem: 'tts',
      code: 'PYTHON_RUNTIME_MISSING',
      title: 'Local speech runtime unavailable',
      message: 'Python 3.10+ runtime for the speech sidecar was not found on this machine.',
      recoveryHint:
        'Install Python 3.10+ with sidecar dependencies (see Help -> Speech Models), or keep using SFM with silent captions and music.',
    });
  }
  if (lower.includes('kokoro') && (lower.includes('onnx') || lower.includes('not provisioned') || lower.includes('.bin'))) {
    return buildInitErrorReport({
      subsystem: 'tts',
      code: 'KOKORO_NOT_PROVISIONED',
      title: 'Kokoro-82M voice pack needs one-time Setup',
      message: rawMessage.slice(0, 200),
      recoveryHint:
        'Click Setup on any Kokoro voice in Onboarding or Settings to download the one-time offline voice pack.',
    });
  }
  if (lower.includes('restart limit') || lower.includes('exited')) {
    return buildInitErrorReport({
      subsystem: 'tts',
      code: 'SIDECAR_CRASHED',
      title: 'Speech engine stopped unexpectedly',
      message: rawMessage.slice(0, 200),
      recoveryHint:
        'Click Restart Voice in Settings, verify your speech model file is intact, or continue in Music-Only mode.',
    });
  }
  return buildInitErrorReport({
    subsystem: 'tts',
    code: 'TTS_INIT_FAILED',
    title: 'Speech voice could not be initialized',
    message: rawMessage.slice(0, 200),
    recoveryHint:
      'SFM continues playing music with text captions. Try Setup or Restart Voice in Settings, or continue in Music-Only mode.',
  });
}
