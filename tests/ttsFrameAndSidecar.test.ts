import { describe, expect, it } from 'vitest';
import {
  TtsPreviewVoicePayloadSchema,
  TtsProvisionPayloadSchema,
  TtsSelectVoicePayloadSchema,
} from '../src/shared/ipc';
import { parseTtsBinaryFrame } from '../src/shared/ttsFrame';

function makeMinimalWav(sampleRate = 24000, numSamples = 240): Uint8Array {
  const dataBytes = numSamples * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const v = new DataView(buf);
  const writeStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  v.setUint32(4, 36 + dataBytes, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  writeStr(36, 'data');
  v.setUint32(40, dataBytes, true);
  return new Uint8Array(buf);
}

function packFrame(meta: unknown, wavBytes: Uint8Array): Uint8Array {
  const metaBytes = new TextEncoder().encode(JSON.stringify(meta));
  const out = new Uint8Array(4 + metaBytes.byteLength + wavBytes.byteLength);
  const view = new DataView(out.buffer);
  view.setUint32(0, metaBytes.byteLength, false);
  out.set(metaBytes, 4);
  out.set(wavBytes, 4 + metaBytes.byteLength);
  return out;
}

describe('parseTtsBinaryFrame', () => {
  it('parses valid binary framed [uint32BE][JSON][RIFF WAV] payloads accurately', () => {
    const wav = makeMinimalWav(24000, 480);
    const frame = packFrame(
      {
        requestId: 'req-7',
        sampleRate: 24000,
        channels: 1,
        sampleFormat: 'pcm_s16le',
        durationMs: 20,
        cues: [{ startMs: 0, endMs: 20, text: 'Hello SFM listeners.' }],
      },
      wav,
    );

    const parsed = parseTtsBinaryFrame(frame);
    expect(parsed.meta.requestId).toBe('req-7');
    expect(parsed.meta.sampleRate).toBe(24000);
    expect(parsed.meta.cues).toEqual([{ startMs: 0, endMs: 20, text: 'Hello SFM listeners.' }]);
    expect(parsed.wavBytes.byteLength).toBe(wav.byteLength);
  });

  it('rejects malformed frames, truncated lengths, and non-WAV payloads', () => {
    expect(() => parseTtsBinaryFrame(new Uint8Array([0, 0]))).toThrow();
    const badWav = packFrame(
      { requestId: 'r1', sampleRate: 24000, cues: [] },
      new Uint8Array(64),
    );
    expect(() => parseTtsBinaryFrame(badWav)).toThrow(/RIFF/);
  });

  it('validates strict 22-voice IPC payload schemas and rejects unlisted or traversal IDs', () => {
    expect(TtsProvisionPayloadSchema.safeParse({ voiceProfileId: 'kokoro:midnight_blend' }).success).toBe(true);
    expect(TtsSelectVoicePayloadSchema.safeParse({ voiceProfileId: 'pocket:marius', pace: 'relaxed' }).success).toBe(true);
    expect(TtsPreviewVoicePayloadSchema.safeParse({ voiceProfileId: 'kokoro:velvet_blend', pace: 'normal' }).success).toBe(true);

    expect(TtsProvisionPayloadSchema.safeParse({ voiceProfileId: 'pocket:custom-hack' }).success).toBe(false);
    expect(TtsSelectVoicePayloadSchema.safeParse({ voiceProfileId: '../evil.wav' }).success).toBe(false);
    expect(TtsPreviewVoicePayloadSchema.safeParse({ voiceProfileId: 'kokoro:unknown' }).success).toBe(false);
  });
});
