import type { InitErrorReport, ModelCopyProgress } from './types';
import type {
  AnyVoiceId,
  CustomVoiceProfile,
  TtsPaceMode,
  VoiceDownloadProgress,
  VoiceEngineKind,
  VoiceProfileId,
} from './voices';

export interface TtsCue {
  startMs: number;
  endMs: number;
  text: string;
}

export interface TtsFrameMeta {
  requestId: string;
  sampleRate: number;
  channels: number;
  sampleFormat: string;
  durationMs: number;
  cues: TtsCue[];
}

export interface TtsBinaryPayload {
  meta: TtsFrameMeta;
  wavBytes: Uint8Array;
}

export type TtsStatusState =
  | 'stopped'
  | 'starting'
  | 'needs_setup'
  | 'provisioning'
  | 'warm'
  | 'degraded';

export interface TtsSidecarStatus {
  state: TtsStatusState;
  voiceReady: boolean;
  sampleRate: number;
  rssMb: number;
  busy: boolean;
  restartCount: number;
  maxRestarts: number;
  sha256: string | null;
  message: string | null;
  activeVoiceId: AnyVoiceId | null;
  activeEngine?: VoiceEngineKind | null;
  pace?: TtsPaceMode;
  torchLoaded?: boolean;
  provisionedVoices: VoiceProfileId[];
  customVoices?: CustomVoiceProfile[];
  provisioningVoiceId?: VoiceProfileId | null;
  downloadProgress?: VoiceDownloadProgress | null;
  copyProgress?: ModelCopyProgress | null;
  voicesDir?: string;
  lastError?: InitErrorReport | null;
  kokoroAvailable?: boolean;
  kokoroBlocker?: string | null;
}

/**
 * Parses SFM's zero-base64 binary TTS frame:
 *   [uint32BE jsonMetaLen][UTF-8 JSON meta][24 kHz WAV bytes]
 */
export function parseTtsBinaryFrame(frame: Uint8Array): TtsBinaryPayload {
  if (!frame || frame.byteLength < 8) {
    throw new Error('TTS binary frame too short');
  }

  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  const metaLen = view.getUint32(0, false);
  if (metaLen === 0 || 4 + metaLen > frame.byteLength) {
    throw new Error(`Invalid TTS frame metadata length: ${metaLen}`);
  }

  const metaSlice = frame.subarray(4, 4 + metaLen);
  const metaJson = new TextDecoder('utf-8').decode(metaSlice);
  const parsed = JSON.parse(metaJson) as Partial<TtsFrameMeta>;

  if (
    typeof parsed.requestId !== 'string' ||
    !parsed.requestId ||
    typeof parsed.sampleRate !== 'number' ||
    !Number.isFinite(parsed.sampleRate) ||
    parsed.sampleRate <= 0 ||
    !Array.isArray(parsed.cues)
  ) {
    throw new Error('Malformed TTS frame metadata');
  }

  const cues: TtsCue[] = parsed.cues.map((c) => {
    if (
      !c ||
      typeof c.startMs !== 'number' ||
      typeof c.endMs !== 'number' ||
      typeof c.text !== 'string' ||
      c.endMs < c.startMs
    ) {
      throw new Error('Invalid TTS cue entry');
    }
    return { startMs: c.startMs, endMs: c.endMs, text: c.text };
  });

  const wavBytes = frame.slice(4 + metaLen);
  if (
    wavBytes.byteLength < 44 ||
    wavBytes[0] !== 0x52 || // 'R'
    wavBytes[1] !== 0x49 || // 'I'
    wavBytes[2] !== 0x46 || // 'F'
    wavBytes[3] !== 0x46 // 'F'
  ) {
    throw new Error('TTS binary payload does not contain valid RIFF WAV header');
  }

  return {
    meta: {
      requestId: parsed.requestId,
      sampleRate: parsed.sampleRate,
      channels: typeof parsed.channels === 'number' ? parsed.channels : 1,
      sampleFormat: typeof parsed.sampleFormat === 'string' ? parsed.sampleFormat : 'pcm_s16le',
      durationMs:
        typeof parsed.durationMs === 'number'
          ? parsed.durationMs
          : cues.length > 0
            ? cues[cues.length - 1].endMs
            : 0,
      cues,
    },
    wavBytes,
  };
}
