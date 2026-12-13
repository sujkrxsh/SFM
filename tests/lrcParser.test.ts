import { describe, expect, it } from 'vitest';
import { findActiveLrcLineIndex, parseLrc } from '../src/main/library/lrcParser';

describe('lrcParser', () => {
  it('parses metadata, multi-timestamp lines, malformed lines, and sorts chronologically', () => {
    const raw = `\uFEFF[ti:Midnight City]
[ar:M83]
[al:Hurry Up]
not a valid line
[99:99.00]invalid seconds ignored
[00:10.50][01:02.25]Waiting in a car
[00:05.00]Opening synth line
[00:15.125]Milliseconds supported
`;

    const doc = parseLrc(raw);
    expect(doc.metadata).toEqual({
      title: 'Midnight City',
      artist: 'M83',
      album: 'Hurry Up',
      offsetMs: 0,
    });
    expect(doc.lines).toEqual([
      { timeMs: 5000, text: 'Opening synth line' },
      { timeMs: 10500, text: 'Waiting in a car' },
      { timeMs: 15125, text: 'Milliseconds supported' },
      { timeMs: 62250, text: 'Waiting in a car' },
    ]);
  });

  it('applies positive and negative [offset:] values safely without negative timestamps', () => {
    const pos = parseLrc(`[offset:500]\n[00:00.20]Too early\n[00:02.00]Second line`);
    expect(pos.lines).toEqual([
      { timeMs: 0, text: 'Too early' },
      { timeMs: 1500, text: 'Second line' },
    ]);

    const neg = parseLrc(`[offset:-750]\n[00:01.00]Delayed line`);
    expect(neg.lines).toEqual([{ timeMs: 1750, text: 'Delayed line' }]);
  });

  it('finds active line index cleanly across boundaries', () => {
    const { lines } = parseLrc(`[00:02.00]A\n[00:05.00]B\n[00:10.00]C`);
    expect(findActiveLrcLineIndex(lines, 1500)).toBe(-1);
    expect(findActiveLrcLineIndex(lines, 2000)).toBe(0);
    expect(findActiveLrcLineIndex(lines, 4999)).toBe(0);
    expect(findActiveLrcLineIndex(lines, 5000)).toBe(1);
    expect(findActiveLrcLineIndex(lines, 12000)).toBe(2);
  });

  it('parses Enhanced LRC word-level timestamps with trailing end markers, mixed Unicode scripts, and graceful line-synced fallback', () => {
    const enhanced = [
      '[00:31.31]<00:31.31>Once <00:32.41>upon <00:32.83>a <00:32.99>time<00:34.52>',
      '[00:21.34]<00:21.34>కాలమే <00:22.45>కంపించినా<00:23.52>',
      '[00:40.00]Plain line without word tags',
    ].join('\n');

    const doc = parseLrc(enhanced);
    expect(doc.synced).toBe(true);
    expect(doc.wordSynced).toBe(true);
    expect(doc.lines.length).toBe(3);

    // Chronologically sorted: Telugu line first (21.34s)
    expect(doc.lines[0].text).toBe('కాలమే కంపించినా');
    expect(doc.lines[0].words).toEqual([
      { startMs: 21340, endMs: 22450, text: 'కాలమే', trailingSpace: true },
      { startMs: 22450, endMs: 23520, text: 'కంపించినా' },
    ]);

    // English line with trailing end marker <00:34.52>
    expect(doc.lines[1].text).toBe('Once upon a time');
    expect(doc.lines[1].words).toEqual([
      { startMs: 31310, endMs: 32410, text: 'Once', trailingSpace: true },
      { startMs: 32410, endMs: 32830, text: 'upon', trailingSpace: true },
      { startMs: 32830, endMs: 32990, text: 'a', trailingSpace: true },
      { startMs: 32990, endMs: 34520, text: 'time' },
    ]);

    // Line without word tags gracefully omits words
    expect(doc.lines[2]).toEqual({ timeMs: 40000, text: 'Plain line without word tags' });

    // Pure line-synced document reports wordSynced: false
    const lineOnly = parseLrc('[00:01.00]Simple line one\n[00:04.00]Simple line two');
    expect(lineOnly.synced).toBe(true);
    expect(lineOnly.wordSynced).toBe(false);
    expect(lineOnly.lines[0].words).toBeUndefined();
  });
});
