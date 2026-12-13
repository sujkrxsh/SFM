import { describe, expect, it } from 'vitest';
import {
  blendOverScrim,
  computeLegibilityScrimAlpha,
  contrastRatio,
  createMidnightFallbackPalette,
  extractPaletteFromRgba,
  relativeLuminance,
  WHITE_TEXT_RGB,
  type RgbColor,
} from '../src/renderer/visuals/palette';

function makeQuadrantImage(colors: RgbColor[], width = 16, height = 16): Uint8ClampedArray {
  const buf = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const c = colors[(y < height / 2 ? 0 : 2) + (x < width / 2 ? 0 : 1)] ?? colors[0];
      const idx = (y * width + x) * 4;
      buf[idx] = c[0];
      buf[idx + 1] = c[1];
      buf[idx + 2] = c[2];
      buf[idx + 3] = 255;
    }
  }
  return buf;
}

describe('palette extraction & WCAG AA contrast scrim math', () => {
  it('returns nocturnal midnight fallback when pixel buffer is empty or fully transparent', () => {
    const empty = extractPaletteFromRgba(new Uint8ClampedArray(0), 0);
    expect(empty.source).toBe('midnight-fallback');
    expect(empty.colors.length).toBe(5);

    const transparent = new Uint8ClampedArray(16 * 4); // alpha = 0
    const res = extractPaletteFromRgba(transparent, 16);
    expect(res.source).toBe('midnight-fallback');
    expect(res.scrimAlpha).toBeGreaterThanOrEqual(0.24);
  });

  it('extracts distinct vibrant colors from multi-hue artwork pixels', () => {
    const srcColors: RgbColor[] = [
      [230, 60, 90],
      [40, 180, 220],
      [245, 190, 50],
      [110, 50, 210],
    ];
    const rgba = makeQuadrantImage(srcColors, 16, 16);
    const palette = extractPaletteFromRgba(rgba, 256);

    expect(palette.source).toBe('artwork');
    expect(palette.colors.length).toBe(5);
    // Ensure distinct hues are represented
    const reds = palette.colors.map((c) => c[0]);
    expect(Math.max(...reds) - Math.min(...reds)).toBeGreaterThan(100);
  });

  it('guarantees WCAG AA >= 4.5:1 contrast scrim even over pure white or neon covers', () => {
    const pureWhite: RgbColor[] = [
      [255, 255, 255],
      [250, 250, 240],
      [245, 245, 255],
      [255, 240, 180],
      [255, 255, 255],
    ];
    const alpha = computeLegibilityScrimAlpha(pureWhite, 4.5);
    expect(alpha).toBeGreaterThanOrEqual(0.5);

    const blended = blendOverScrim([255, 255, 255], alpha);
    expect(contrastRatio(WHITE_TEXT_RGB, blended)).toBeGreaterThanOrEqual(4.5);

    // Midnight fallback needs minimal scrim while still exceeding WCAG AA
    const midnight = createMidnightFallbackPalette();
    expect(midnight.scrimAlpha).toBeLessThan(alpha);
    for (const c of midnight.colors) {
      expect(contrastRatio(WHITE_TEXT_RGB, blendOverScrim(c, midnight.scrimAlpha))).toBeGreaterThanOrEqual(4.5);
    }
    expect(relativeLuminance([0, 0, 0])).toBe(0);
    expect(relativeLuminance([255, 255, 255])).toBeCloseTo(1, 5);
  });
});
