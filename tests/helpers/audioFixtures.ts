import fs from 'node:fs';

/**
 * Synthesizes a valid minimal RIFF/WAVE PCM buffer parseable by music-metadata.
 */
export function buildValidWavBuffer(durationSec = 1.0, sampleRate = 22050): Buffer {
  const numSamples = Math.max(256, Math.floor(sampleRate * durationSec));
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}

/**
 * Synthesizes a valid minimal MPEG-1 Layer III (MP3, 128 kbps, 44.1 kHz, mono) buffer
 * consisting of 4 valid 417-byte frames, parseable by music-metadata and prependable with ID3v2 tags.
 */
export function buildValidMp3Buffer(frameCount = 4): Buffer {
  // Header: 0xFF 0xFB (sync + MPEG1 + Layer III + no CRC), 0x90 (128 kbps + 44100 Hz + no padding), 0xC4 (mono)
  const frameLen = 417;
  const frames: Buffer[] = [];
  for (let i = 0; i < frameCount; i += 1) {
    const f = Buffer.alloc(frameLen, 0);
    f[0] = 0xff;
    f[1] = 0xfb;
    f[2] = 0x90;
    f[3] = 0xc4;
    frames.push(f);
  }
  return Buffer.concat(frames);
}

/**
 * Synthesizes a valid minimal FLAC buffer ('fLaC' + 34-byte STREAMINFO last-block)
 * parseable by music-metadata and compatible with Vorbis Comment block injection.
 */
export function buildValidFlacBuffer(sampleRate = 44100, totalSamples = 44100): Buffer {
  const header = Buffer.from('fLaC', 'ascii');
  // Block header: last-metadata-block flag (0x80) | STREAMINFO (0) + 24-bit length = 34
  const blockHdr = Buffer.from([0x80, 0x00, 0x00, 34]);
  const info = Buffer.alloc(34, 0);
  info.writeUInt16BE(4096, 0); // min block size
  info.writeUInt16BE(4096, 2); // max block size
  // bytes 10..17: 20-bit sampleRate | 3-bit (channels-1) | 5-bit (bps-1) | 36-bit totalSamples
  const sr20 = sampleRate & 0xfffff;
  const ch3 = 1; // 2 channels -> ch-1 = 1
  const bps5 = 15; // 16 bits -> bps-1 = 15
  info[10] = (sr20 >> 12) & 0xff;
  info[11] = (sr20 >> 4) & 0xff;
  info[12] = ((sr20 & 0x0f) << 4) | (ch3 << 1) | ((bps5 >> 4) & 0x01);
  info[13] = ((bps5 & 0x0f) << 4) | Math.floor(totalSamples / 0x100000000);
  info.writeUInt32BE(totalSamples >>> 0, 14);
  return Buffer.concat([header, blockHdr, info]);
}

export function writeValidAudioFixture(filePath: string, format: 'mp3' | 'wav' | 'flac'): void {
  const buf =
    format === 'mp3'
      ? buildValidMp3Buffer()
      : format === 'flac'
        ? buildValidFlacBuffer()
        : buildValidWavBuffer();
  fs.writeFileSync(filePath, buf);
}
