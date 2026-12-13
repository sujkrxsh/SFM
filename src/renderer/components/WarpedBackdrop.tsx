import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  FrameBudgetMonitor,
  type FrameBudgetSnapshot,
} from '../visuals/frameBudget';
import { rgbToCss, type BackdropPalette, type RgbColor } from '../visuals/palette';

const VERTEX_SHADER = `
attribute vec2 a_pos;
varying vec2 v_uv;
void main() {
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}
`;

const FRAGMENT_SHADER = `
precision mediump float;
varying vec2 v_uv;

uniform vec2 u_res;
uniform float u_time;
uniform float u_energy;
uniform vec3 u_c0;
uniform vec3 u_c1;
uniform vec3 u_c2;
uniform vec3 u_c3;
uniform vec3 u_c4;

uniform sampler2D u_texPrev;
uniform sampler2D u_texCurr;
uniform float u_hasPrevTex;
uniform float u_hasCurrTex;
uniform float u_texBlend;

float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = hash21(i);
  float b = hash21(i + vec2(1.0, 0.0));
  float c = hash21(i + vec2(0.0, 1.0));
  float d = hash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

float softCloud(vec2 p) {
  float v = 0.65 * noise(p);
  v += 0.35 * noise(p * 1.85 + vec2(3.1, 1.7));
  return v;
}

// 5-tap softly warped cover-texture ambient bloom (NPV Ambience feel)
vec3 sampleAmbientCover(sampler2D tex, vec2 uv, vec2 drift, float t) {
  vec2 c = clamp(uv * 0.78 + 0.11 + (drift - 0.5) * 0.14, 0.04, 0.96);
  float r = 0.085;
  vec2 rot = vec2(cos(t * 0.35), sin(t * 0.35)) * r;
  vec2 perp = vec2(-rot.y, rot.x);

  vec3 s0 = texture2D(tex, c).rgb;
  vec3 s1 = texture2D(tex, clamp(c + rot, 0.03, 0.97)).rgb;
  vec3 s2 = texture2D(tex, clamp(c - rot, 0.03, 0.97)).rgb;
  vec3 s3 = texture2D(tex, clamp(c + perp, 0.03, 0.97)).rgb;
  vec3 s4 = texture2D(tex, clamp(c - perp, 0.03, 0.97)).rgb;
  return (s0 * 0.28 + (s1 + s2 + s3 + s4) * 0.18);
}

vec3 boostSaturation(vec3 rgb, float sat) {
  float luma = dot(rgb, vec3(0.2126, 0.7152, 0.0722));
  return clamp(mix(vec3(luma), rgb, sat), 0.0, 1.0);
}

void main() {
  vec2 aspect = vec2(u_res.x / max(u_res.y, 1.0), 1.0);
  vec2 uv = (v_uv - 0.5) * aspect;
  float t = u_time * (0.032 + 0.034 * u_energy);

  vec2 drift = vec2(
    softCloud(uv * 0.85 + vec2(t * 0.68, -t * 0.44)),
    softCloud(uv * 0.85 + vec2(-t * 0.52 + 4.2, t * 0.38 + 1.8))
  );
  vec2 w = uv + (0.24 + 0.08 * u_energy) * (drift - 0.5);

  // Broad, luminous out-of-focus palette fields
  vec2 p0 = vec2(-0.46 + 0.16 * sin(t * 0.7),  0.34 + 0.14 * cos(t * 0.5));
  vec2 p1 = vec2( 0.44 + 0.15 * cos(t * 0.6),  0.26 + 0.15 * sin(t * 0.45));
  vec2 p2 = vec2(-0.28 + 0.18 * cos(t * 0.4), -0.38 + 0.14 * sin(t * 0.6));
  vec2 p3 = vec2( 0.36 + 0.14 * sin(t * 0.5), -0.32 + 0.16 * cos(t * 0.65));

  float w0 = exp(-1.15 * dot(w - p0, w - p0));
  float w1 = exp(-1.05 * dot(w - p1, w - p1));
  float w2 = exp(-1.10 * dot(w - p2, w - p2));
  float w3 = exp(-1.20 * dot(w - p3, w - p3));
  float w4 = 0.62 + 0.22 * softCloud(w * 0.95);

  float sumW = max(w0 + w1 + w2 + w3 + w4, 0.001);
  vec3 paletteCol = (u_c0 * w0 + u_c1 * w1 + u_c2 * w2 + u_c3 * w3 + u_c4 * w4) / sumW;

  // Flip Y for HTML canvas texture coordinates; skip prev texture 5-tap lookup once blend finishes
  vec2 texUv = vec2(v_uv.x, 1.0 - v_uv.y);
  vec3 currSample = u_hasCurrTex > 0.5 ? sampleAmbientCover(u_texCurr, texUv, drift, t) : paletteCol;
  vec3 coverField = currSample;
  if (u_texBlend < 0.995) {
    vec3 prevSample = u_hasPrevTex > 0.5 ? sampleAmbientCover(u_texPrev, texUv, drift, t) : paletteCol;
    coverField = mix(prevSample, currSample, u_texBlend);
  }
  float coverWeight = mix(u_hasPrevTex, u_hasCurrTex, u_texBlend) * 0.64;

  vec3 col = mix(paletteCol, boostSaturation(coverField, 1.24), coverWeight);

  // Deep velvety Noctis luminance shaping (rich dark tonal floor, WCAG AA legibility)
  col = pow(clamp(col, 0.0, 1.0), vec3(1.18)) * 0.72;
  float vig = 1.0 - 0.46 * dot(v_uv - 0.5, v_uv - 0.5) * 2.1;
  col *= clamp(vig, 0.38, 1.0);

  // Subtle procedural micro-grain to eliminate 8-bit dark-gradient banding
  float grain = (hash21(gl_FragCoord.xy + fract(u_time) * 19.0) - 0.5) * (2.4 / 255.0);
  col = clamp(col + grain, 0.0, 1.0);

  gl_FragColor = vec4(col, 1.0);
}
`;

const TRANSITION_MS = 1050;

function toUnitRgb(rgb: RgbColor): [number, number, number] {
  return [rgb[0] / 255, rgb[1] / 255, rgb[2] / 255];
}

function compileShader(
  gl: WebGLRenderingContext,
  type: number,
  source: string,
): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

function createAmbientTexture(gl: WebGLRenderingContext): WebGLTexture | null {
  const tex = gl.createTexture();
  if (!tex) return null;
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texImage2D(
    gl.TEXTURE_2D,
    0,
    gl.RGBA,
    1,
    1,
    0,
    gl.RGBA,
    gl.UNSIGNED_BYTE,
    new Uint8Array([12, 14, 22, 255]),
  );
  return tex;
}

function rasterizeSoftCover(img: HTMLImageElement): HTMLCanvasElement | null {
  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 64;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.filter = 'blur(5px) saturate(1.18)';
  ctx.drawImage(img, -6, -6, 76, 76);
  return canvas;
}

interface WarpedBackdropProps {
  palette: BackdropPalette;
  artworkUrl?: string | null;
  isPlaying: boolean;
  isSpeaking: boolean;
  yieldGpu?: boolean;
  onMetricsChange?: (metrics: FrameBudgetSnapshot) => void;
}

export const WarpedBackdrop: React.FC<WarpedBackdropProps> = ({
  palette,
  artworkUrl = null,
  isPlaying,
  isSpeaking,
  yieldGpu = false,
  onMetricsChange,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [renderMode, setRenderMode] = useState<'webgl' | 'css-fallback'>('webgl');

  const targetColorsRef = useRef<[number, number, number][]>(palette.colors.map(toUnitRgb));
  const fromColorsRef = useRef<[number, number, number][]>(palette.colors.map(toUnitRgb));
  const currentColorsRef = useRef<[number, number, number][]>(palette.colors.map(toUnitRgb));
  const transitionStartRef = useRef<number>(performance.now());
  const shiftSurgeUntilRef = useRef<number>(0);

  const pendingCoverRef = useRef<{
    version: number;
    canvas: HTMLCanvasElement | null;
  }>({ version: 0, canvas: null });
  const coverVersionCounterRef = useRef(0);

  const isPlayingRef = useRef(isPlaying);
  const isSpeakingRef = useRef(isSpeaking);
  const yieldGpuRef = useRef(yieldGpu);
  const metricsCbRef = useRef(onMetricsChange);

  isPlayingRef.current = isPlaying;
  isSpeakingRef.current = isSpeaking;
  yieldGpuRef.current = yieldGpu;
  metricsCbRef.current = onMetricsChange;

  useEffect(() => {
    fromColorsRef.current = currentColorsRef.current.map((c) => [...c] as [number, number, number]);
    targetColorsRef.current = palette.colors.map(toUnitRgb);
    const now = performance.now();
    transitionStartRef.current = now;
    shiftSurgeUntilRef.current = now + 1500;
  }, [palette]);

  useEffect(() => {
    if (isSpeaking) {
      shiftSurgeUntilRef.current = performance.now() + 1800;
    }
  }, [isSpeaking]);

  // Load and pre-soften cover artwork into a 64x64 offscreen canvas for WebGL texture crossfade
  useEffect(() => {
    if (!artworkUrl) {
      coverVersionCounterRef.current += 1;
      pendingCoverRef.current = { version: coverVersionCounterRef.current, canvas: null };
      return;
    }

    let cancelled = false;
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      if (cancelled) return;
      const softened = rasterizeSoftCover(img);
      coverVersionCounterRef.current += 1;
      pendingCoverRef.current = { version: coverVersionCounterRef.current, canvas: softened };
    };
    img.onerror = () => {
      if (cancelled) return;
      coverVersionCounterRef.current += 1;
      pendingCoverRef.current = { version: coverVersionCounterRef.current, canvas: null };
    };
    img.src = artworkUrl;

    return () => {
      cancelled = true;
    };
  }, [artworkUrl]);

  useEffect(() => {
    const monitor = new FrameBudgetMonitor();
    const reportMetrics = (snap: FrameBudgetSnapshot) => {
      setRenderMode(snap.mode);
      metricsCbRef.current?.(snap);
    };

    const reducedMotionQuery =
      typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-reduced-motion: reduce)')
        : null;

    if (reducedMotionQuery?.matches) {
      reportMetrics(monitor.forceFallback('reduced-motion'));
      return;
    }

    const canvas = canvasRef.current;
    if (!canvas) {
      reportMetrics(monitor.forceFallback('webgl-unavailable'));
      return;
    }

    const gl = canvas.getContext('webgl', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      powerPreference: 'low-power',
      preserveDrawingBuffer: false,
    });

    if (!gl) {
      reportMetrics(monitor.forceFallback('webgl-unavailable'));
      return;
    }

    const vs = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER);
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER);
    if (!vs || !fs) {
      reportMetrics(monitor.forceFallback('webgl-unavailable'));
      return;
    }

    const program = gl.createProgram();
    if (!program) {
      reportMetrics(monitor.forceFallback('webgl-unavailable'));
      return;
    }
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);

    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      gl.deleteProgram(program);
      reportMetrics(monitor.forceFallback('webgl-unavailable'));
      return;
    }

    gl.useProgram(program);

    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
      gl.STATIC_DRAW,
    );

    const posLoc = gl.getAttribLocation(program, 'a_pos');
    gl.enableVertexAttribArray(posLoc);
    gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);

    const uRes = gl.getUniformLocation(program, 'u_res');
    const uTime = gl.getUniformLocation(program, 'u_time');
    const uEnergy = gl.getUniformLocation(program, 'u_energy');
    const uColors = [
      gl.getUniformLocation(program, 'u_c0'),
      gl.getUniformLocation(program, 'u_c1'),
      gl.getUniformLocation(program, 'u_c2'),
      gl.getUniformLocation(program, 'u_c3'),
      gl.getUniformLocation(program, 'u_c4'),
    ];
    const uTexPrev = gl.getUniformLocation(program, 'u_texPrev');
    const uTexCurr = gl.getUniformLocation(program, 'u_texCurr');
    const uHasPrevTex = gl.getUniformLocation(program, 'u_hasPrevTex');
    const uHasCurrTex = gl.getUniformLocation(program, 'u_hasCurrTex');
    const uTexBlend = gl.getUniformLocation(program, 'u_texBlend');

    let texPrev = createAmbientTexture(gl);
    let texCurr = createAmbientTexture(gl);
    let hasPrevTex = 0;
    let hasCurrTex = 0;
    let appliedCoverVersion = 0;
    let texTransitionStart = performance.now();

    gl.uniform1i(uTexPrev, 0);
    gl.uniform1i(uTexCurr, 1);

    const resize = () => {
      // Soft ambient mesh looks identical upscaled from <= 768x432 while cutting GPU fill-rate by ~60%
      const scale = Math.min(window.devicePixelRatio || 1, 1.25) * 0.38;
      const w = Math.min(768, Math.max(160, Math.floor(window.innerWidth * scale)));
      const h = Math.min(432, Math.max(120, Math.floor(window.innerHeight * scale)));
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      gl.viewport(0, 0, canvas.width, canvas.height);
    };
    resize();
    window.addEventListener('resize', resize);

    let rafId = 0;
    let disposed = false;
    let lastTs = performance.now();
    let elapsedSec = 0;
    let smoothedEnergy = 0.2;
    let lastReportAt = performance.now();

    const onContextLost = (e: Event) => {
      e.preventDefault();
      disposed = true;
      cancelAnimationFrame(rafId);
      reportMetrics(monitor.forceFallback('webgl-context-lost'));
    };
    canvas.addEventListener('webglcontextlost', onContextLost);

    const onReducedMotionChange = (e: MediaQueryListEvent) => {
      if (e.matches) {
        disposed = true;
        cancelAnimationFrame(rafId);
        reportMetrics(monitor.forceFallback('reduced-motion'));
      }
    };
    reducedMotionQuery?.addEventListener?.('change', onReducedMotionChange);

    const renderFrame = (now: number) => {
      if (disposed) return;

      if (document.visibilityState === 'hidden') {
        rafId = 0;
        return;
      }

      const deltaMs = now - lastTs;
      if (yieldGpuRef.current && deltaMs < 50) {
        rafId = requestAnimationFrame(renderFrame);
        return;
      }
      lastTs = now;

      let snap = monitor.getSnapshot();
      if (!yieldGpuRef.current) {
        snap = monitor.recordFrame(deltaMs);
        if (snap.mode === 'css-fallback') {
          disposed = true;
          reportMetrics(snap);
          return;
        }
      }

      // Upload newly loaded cover texture & swap prev/curr for smooth 1.8 s crossfade
      const pending = pendingCoverRef.current;
      if (pending.version !== appliedCoverVersion) {
        appliedCoverVersion = pending.version;
        const oldPrev = texPrev;
        texPrev = texCurr;
        texCurr = oldPrev;
        hasPrevTex = hasCurrTex;

        if (pending.canvas && texCurr) {
          gl.activeTexture(gl.TEXTURE1);
          gl.bindTexture(gl.TEXTURE_2D, texCurr);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, pending.canvas);
          hasCurrTex = 1;
        } else {
          hasCurrTex = 0;
        }
        texTransitionStart = now;
      }

      elapsedSec += Math.min(deltaMs, 100) / 1000;
      const surgeActive = now < shiftSurgeUntilRef.current ? 0.55 : 0;
      const targetEnergy = Math.min(
        1.65,
        (isSpeakingRef.current ? 1.25 : isPlayingRef.current ? 0.78 : 0.22) + surgeActive,
      );
      smoothedEnergy += (targetEnergy - smoothedEnergy) * 0.085;

      const rawT = Math.min(1, Math.max(0, (now - transitionStartRef.current) / TRANSITION_MS));
      const easedT = rawT * rawT * (3 - 2 * rawT);

      const rawTexT = Math.min(1, Math.max(0, (now - texTransitionStart) / TRANSITION_MS));
      const easedTexT = rawTexT * rawTexT * (3 - 2 * rawTexT);

      for (let i = 0; i < 5; i++) {
        const a = fromColorsRef.current[i];
        const b = targetColorsRef.current[i];
        const cur: [number, number, number] = [
          a[0] + (b[0] - a[0]) * easedT,
          a[1] + (b[1] - a[1]) * easedT,
          a[2] + (b[2] - a[2]) * easedT,
        ];
        currentColorsRef.current[i] = cur;
        gl.uniform3f(uColors[i], cur[0], cur[1], cur[2]);
      }

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, texPrev);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, texCurr);

      gl.uniform1f(uHasPrevTex, hasPrevTex);
      gl.uniform1f(uHasCurrTex, hasCurrTex);
      gl.uniform1f(uTexBlend, easedTexT);
      gl.uniform2f(uRes, canvas.width, canvas.height);
      gl.uniform1f(uTime, elapsedSec);
      gl.uniform1f(uEnergy, smoothedEnergy);
      gl.drawArrays(gl.TRIANGLES, 0, 6);

      if (now - lastReportAt >= 2000) {
        lastReportAt = now;
        metricsCbRef.current?.(snap);
      }

      rafId = requestAnimationFrame(renderFrame);
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        if (rafId) {
          cancelAnimationFrame(rafId);
          rafId = 0;
        }
      } else if (!disposed && rafId === 0) {
        lastTs = performance.now();
        rafId = requestAnimationFrame(renderFrame);
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);

    reportMetrics(monitor.getSnapshot());
    if (document.visibilityState !== 'hidden') {
      rafId = requestAnimationFrame(renderFrame);
    }

    return () => {
      disposed = true;
      cancelAnimationFrame(rafId);
      window.removeEventListener('resize', resize);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      canvas.removeEventListener('webglcontextlost', onContextLost);
      reducedMotionQuery?.removeEventListener?.('change', onReducedMotionChange);
      if (texPrev) gl.deleteTexture(texPrev);
      if (texCurr) gl.deleteTexture(texCurr);
      gl.deleteBuffer(buffer);
      gl.deleteProgram(program);
      gl.deleteShader(vs);
      gl.deleteShader(fs);
    };
  }, []);

  const cssMeshStyle = useMemo<React.CSSProperties>(() => {
    const [c0, c1, c2, c3, c4] = palette.colors;
    return {
      backgroundColor: rgbToCss(c4),
      backgroundImage: [
        `radial-gradient(circle at 18% 24%, ${rgbToCss(c0, 0.85)} 0%, transparent 56%)`,
        `radial-gradient(circle at 82% 22%, ${rgbToCss(c1, 0.82)} 0%, transparent 58%)`,
        `radial-gradient(circle at 28% 82%, ${rgbToCss(c2, 0.78)} 0%, transparent 56%)`,
        `radial-gradient(circle at 78% 76%, ${rgbToCss(c3, 0.75)} 0%, transparent 60%)`,
      ].join(', '),
    };
  }, [palette.colors]);

  return (
    <div
      className="backdrop-root"
      data-render-mode={renderMode}
      aria-hidden="true"
    >
      {renderMode === 'webgl' ? (
        <canvas ref={canvasRef} className="backdrop-canvas" />
      ) : (
        <div className="backdrop-css-fallback" style={cssMeshStyle} />
      )}
      <div
        className="backdrop-scrim"
        style={{ backgroundColor: `rgba(8, 10, 16, ${palette.scrimAlpha})` }}
      />
    </div>
  );
};
