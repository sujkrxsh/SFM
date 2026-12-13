export type RgbColor = [number, number, number]; // 0..255

export interface BackdropPalette {
  colors: [RgbColor, RgbColor, RgbColor, RgbColor, RgbColor];
  accent: RgbColor;
  scrimAlpha: number; // 0..0.85 dark scrim overlay guaranteeing WCAG AA >= 4.5:1 for white text
  source: 'artwork' | 'midnight-fallback';
}

export const MIDNIGHT_FALLBACK_COLORS: [RgbColor, RgbColor, RgbColor, RgbColor, RgbColor] = [
  [14, 20, 40],   // deep nocturnal navy
  [28, 36, 74],   // midnight indigo
  [54, 42, 92],   // twilight violet
  [22, 66, 94],   // calm ocean cyan-slate
  [12, 16, 28],   // obsidian shadow anchor
];

export const WHITE_TEXT_RGB: RgbColor = [245, 247, 255];
export const SCRIM_BASE_RGB: RgbColor = [8, 10, 16];

function srgbChannelToLinear(channel255: number): number {
  const c = Math.max(0, Math.min(255, channel255)) / 255;
  return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

/**
 * WCAG 2.1 relative luminance in [0, 1].
 */
export function relativeLuminance(rgb: RgbColor): number {
  const r = srgbChannelToLinear(rgb[0]);
  const g = srgbChannelToLinear(rgb[1]);
  const b = srgbChannelToLinear(rgb[2]);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/**
 * WCAG 2.1 contrast ratio in [1, 21].
 */
export function contrastRatio(fg: RgbColor, bg: RgbColor): number {
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

export function blendOverScrim(bg: RgbColor, scrimAlpha: number): RgbColor {
  const a = Math.max(0, Math.min(1, scrimAlpha));
  return [
    Math.round(bg[0] * (1 - a) + SCRIM_BASE_RGB[0] * a),
    Math.round(bg[1] * (1 - a) + SCRIM_BASE_RGB[1] * a),
    Math.round(bg[2] * (1 - a) + SCRIM_BASE_RGB[2] * a),
  ];
}

/**
 * Computes the minimum dark scrim opacity over the warped backdrop so that white UI text
 * maintains at least `minContrast` (default 4.5:1 WCAG AA) against even the brightest
 * extracted palette color.
 */
export function computeLegibilityScrimAlpha(
  colors: readonly RgbColor[],
  minContrast = 4.5,
): number {
  let brightest: RgbColor = colors[0] ?? MIDNIGHT_FALLBACK_COLORS[0];
  let maxLum = relativeLuminance(brightest);
  for (const c of colors) {
    const lum = relativeLuminance(c);
    if (lum > maxLum) {
      maxLum = lum;
      brightest = c;
    }
  }

  // Always retain a subtle 0.24 atmospheric base scrim; increase until WCAG AA passes
  for (let step = 24; step <= 86; step += 2) {
    const alpha = step / 100;
    const effectiveBg = blendOverScrim(brightest, alpha);
    if (contrastRatio(WHITE_TEXT_RGB, effectiveBg) >= minContrast) {
      return Number(alpha.toFixed(2));
    }
  }
  return 0.86;
}

function rgbSaturation(rgb: RgbColor): number {
  const r = rgb[0] / 255;
  const g = rgb[1] / 255;
  const b = rgb[2] / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  if (max === min) return 0;
  const d = max - min;
  const l = (max + min) / 2;
  return l > 0.5 ? d / (2 - max - min) : d / (max + min);
}

function perceptualDistanceSq(a: RgbColor, b: RgbColor): number {
  // Redmean weighted Euclidean perceptual distance
  const rMean = (a[0] + b[0]) / 2;
  const dr = a[0] - b[0];
  const dg = a[1] - b[1];
  const db = a[2] - b[2];
  return (2 + rMean / 256) * dr * dr + 4 * dg * dg + (2 + (255 - rMean) / 256) * db * db;
}

export function createMidnightFallbackPalette(): BackdropPalette {
  return {
    colors: [...MIDNIGHT_FALLBACK_COLORS] as [RgbColor, RgbColor, RgbColor, RgbColor, RgbColor],
    accent: [122, 162, 255],
    scrimAlpha: computeLegibilityScrimAlpha(MIDNIGHT_FALLBACK_COLORS),
    source: 'midnight-fallback',
  };
}

/**
 * Extracts 5 perceptually distinct vibrant colors from raw RGBA pixel data (e.g., 48x48 offscreen canvas).
 */
export function extractPaletteFromRgba(
  rgba: Uint8ClampedArray | Uint8Array,
  pixelCount: number,
): BackdropPalette {
  if (!rgba || pixelCount <= 0 || rgba.length < pixelCount * 4) {
    return createMidnightFallbackPalette();
  }

  // Quantize into 5-bit per channel buckets (32x32x32 color cube)
  const buckets = new Map<number, { count: number; rSum: number; gSum: number; bSum: number }>();

  for (let i = 0; i < pixelCount; i++) {
    const idx = i * 4;
    const alpha = rgba[idx + 3];
    if (alpha < 128) continue;

    const r = rgba[idx];
    const g = rgba[idx + 1];
    const b = rgba[idx + 2];
    const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
    const existing = buckets.get(key);
    if (existing) {
      existing.count += 1;
      existing.rSum += r;
      existing.gSum += g;
      existing.bSum += b;
    } else {
      buckets.set(key, { count: 1, rSum: r, gSum: g, bSum: b });
    }
  }

  if (buckets.size === 0) {
    return createMidnightFallbackPalette();
  }

  // Score buckets by frequency * perceptual vibrancy (favoring saturated mid-tones, avoiding pure black/white mud)
  const candidates = Array.from(buckets.values()).map((b) => {
    const rgb: RgbColor = [
      Math.round(b.rSum / b.count),
      Math.round(b.gSum / b.count),
      Math.round(b.bSum / b.count),
    ];
    const sat = rgbSaturation(rgb);
    const lum = relativeLuminance(rgb);
    const midtoneWeight = lum < 0.02 || lum > 0.92 ? 0.35 : 1.0;
    const score = Math.sqrt(b.count) * (0.45 + sat * 1.45) * midtoneWeight;
    return { rgb, score, sat, lum };
  });

  candidates.sort((a, b) => b.score - a.score);

  const selected: RgbColor[] = [];
  const MIN_DIST_SQ = 2600; // ~51 perceptual units apart

  for (const cand of candidates) {
    if (selected.length >= 5) break;
    const tooClose = selected.some((s) => perceptualDistanceSq(s, cand.rgb) < MIN_DIST_SQ);
    if (!tooClose) {
      selected.push(cand.rgb);
    }
  }

  // Fill remaining slots with slightly loosened distance or nocturnal anchors
  for (const cand of candidates) {
    if (selected.length >= 5) break;
    if (!selected.some((s) => perceptualDistanceSq(s, cand.rgb) < 400)) {
      selected.push(cand.rgb);
    }
  }

  let fallbackIdx = 0;
  while (selected.length < 5) {
    selected.push(MIDNIGHT_FALLBACK_COLORS[fallbackIdx % MIDNIGHT_FALLBACK_COLORS.length]);
    fallbackIdx += 1;
  }

  // Choose the most vibrant extracted color as accent (gentle brightness floor for glow)
  let accent = selected[0];
  let bestAccentScore = -1;
  for (const c of selected) {
    const sat = rgbSaturation(c);
    const lum = relativeLuminance(c);
    const score = sat * 1.5 + (lum > 0.08 && lum < 0.78 ? 0.5 : 0.1);
    if (score > bestAccentScore) {
      bestAccentScore = score;
      accent = c;
    }
  }

  const colors = selected.slice(0, 5) as [RgbColor, RgbColor, RgbColor, RgbColor, RgbColor];
  return {
    colors,
    accent,
    scrimAlpha: computeLegibilityScrimAlpha(colors, 4.5),
    source: 'artwork',
  };
}

export function rgbToCss(rgb: RgbColor, alpha = 1): string {
  if (alpha >= 1) return `rgb(${rgb[0]}, ${rgb[1]}, ${rgb[2]})`;
  return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${alpha})`;
}

/**
 * Loads an artwork URL (exclusively `sfm-media://art/<hash>`) onto a small offscreen canvas
 * and extracts its perceptual 5-color palette. Falls back safely on error.
 */
export async function loadPaletteFromArtworkUrl(url: string | null): Promise<BackdropPalette> {
  if (!url) return createMidnightFallbackPalette();

  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      try {
        const size = 48;
        const canvas = document.createElement('canvas');
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) {
          resolve(createMidnightFallbackPalette());
          return;
        }
        ctx.drawImage(img, 0, 0, size, size);
        const imgData = ctx.getImageData(0, 0, size, size);
        resolve(extractPaletteFromRgba(imgData.data, size * size));
      } catch {
        resolve(createMidnightFallbackPalette());
      }
    };
    img.onerror = () => resolve(createMidnightFallbackPalette());
    img.src = url;
  });
}
