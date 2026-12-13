import React, { useEffect, useRef, useState } from 'react';
import { hexToRgbTuple } from '../../shared/voices';
import type { BackdropPalette, RgbColor } from '../visuals/palette';

export type AzelmaOrbState = 'idle' | 'planning' | 'speaking';
export type AzelmaOrbSize = 'splash' | 'hero' | 'stage' | 'compact';

interface AzelmaOrbProps {
  state: AzelmaOrbState;
  size?: AzelmaOrbSize;
  palette: BackdropPalette;
  voicePalette?: readonly [string, string, string];
  useVoicePaletteOnly?: boolean;
  avatarUrl?: string | null;
  hostDisplayName: string;
  voiceReady: boolean;
  disabled?: boolean;
  interactive?: boolean;
  showCaption?: boolean;
  pulseBoost?: number;
  getVoiceAmplitude: () => number;
  onClick?: () => void;
}

const CSS_SIZE_BY_VARIANT: Record<AzelmaOrbSize, number> = {
  splash: 196,
  hero: 176,
  stage: 68,
  compact: 48,
};

const VERTEX_SHADER_SRC = `
  attribute vec2 a_pos;
  void main() {
    gl_Position = vec4(a_pos, 0.0, 1.0);
  }
`;

// Zero-dependency 3D translucent Siri-style waveform orb:
// - Ray-shaded glass sphere with internal depth, Fresnel rim refraction, and studio specular arc
// - 4 intersecting 3D equatorial sinusoidal ribbons with chromatic dispersion
// - Audio-reactive amplitude/thickness/luminosity driven directly from VoiceBus AnalyserNode
const FRAGMENT_SHADER_SRC = `
  precision highp float;

  uniform vec2 u_res;
  uniform float u_time;
  uniform float u_amp;
  uniform float u_planning;
  uniform float u_speaking;
  uniform vec3 u_col1;
  uniform vec3 u_col2;
  uniform vec3 u_col3;

  vec3 evalRibbon(
    vec2 p,
    float z,
    float freq,
    float speed,
    float phase,
    float amp,
    float tilt,
    float width,
    vec3 tint
  ) {
    float ca = cos(tilt);
    float sa = sin(tilt);
    vec2 q = vec2(p.x * ca - p.y * sa, p.x * sa + p.y * ca);
    float curveY = q.y / (0.68 + 0.36 * z);
    float env = pow(max(0.0, 1.0 - q.x * q.x * 1.12), 1.35);

    float waveBase =
      sin(q.x * freq + u_time * speed + phase) * 0.62 +
      sin(q.x * (freq * 1.85) - u_time * (speed * 1.3) + phase * 1.7) * 0.38;
    float yWave = waveBase * amp * env;

    float disp = 0.018 + u_planning * 0.016 + u_speaking * (0.024 + u_amp * 0.028);
    float dR = abs(curveY - (yWave + disp));
    float dG = abs(curveY - yWave);
    float dB = abs(curveY - (yWave - disp));

    float w = width * (1.0 + u_planning * 0.24 + u_amp * 0.72);
    float coreR = exp(-pow(dR / w, 1.55));
    float coreG = exp(-pow(dG / w, 1.55));
    float coreB = exp(-pow(dB / w, 1.55));

    float haloW = w * (3.6 + u_speaking * 0.7 + u_planning * 0.5);
    float haloR = exp(-pow(dR / haloW, 1.45)) * 0.44;
    float haloG = exp(-pow(dG / haloW, 1.45)) * 0.44;
    float haloB = exp(-pow(dB / haloW, 1.45)) * 0.44;

    vec3 ribbon = vec3(coreR + haloR, coreG + haloG, coreB + haloB) * tint;
    float hot = exp(-pow(dG / (w * 0.42), 2.0)) * (0.32 + u_speaking * 0.16 + u_amp * 0.14);
    return (ribbon + vec3(hot)) * (0.45 + 0.55 * env) * (0.42 + 0.58 * z);
  }

  void main() {
    vec2 uv = (gl_FragCoord.xy / u_res) * 2.0 - 1.0;
    float r = length(uv);

    float sphereMask = 1.0 - smoothstep(0.91, 0.968, r);
    if (sphereMask <= 0.001) {
      gl_FragColor = vec4(0.0);
      return;
    }

    float z = sqrt(max(0.0, 1.0 - min(1.0, r * r * 1.06)));
    vec3 normal = normalize(vec3(uv, max(0.05, z)));

    float breathe = 0.5 + 0.5 * sin(u_time * 1.55);
    vec3 deepCore = mix(vec3(0.04, 0.05, 0.09), u_col2 * 0.30, 0.62);
    vec3 innerTint = mix(u_col1, u_col3, 0.5 + 0.5 * uv.x) * (0.24 + 0.10 * breathe + u_planning * 0.14 + u_speaking * (0.22 + u_amp * 0.22));
    vec3 color = mix(deepCore, innerTint, pow(z, 0.82));

    float speedScale = 0.92 + u_planning * 2.65 + u_speaking * (1.15 + u_amp * 1.85);
    float baseAmp = 0.14 + u_planning * 0.13 + u_speaking * (0.16 + u_amp * 0.64);
    float baseWidth = 0.042 + u_planning * 0.012 + u_speaking * (0.016 + u_amp * 0.012);
    float planSwirl = u_planning * (0.58 * sin(u_time * 1.85));

    vec3 w1 = evalRibbon(
      uv, z,
      3.5 + u_planning * 1.45,
      1.20 * speedScale,
      0.0,
      baseAmp * 1.12,
      0.18 * sin(u_time * 0.52) + planSwirl,
      baseWidth,
      u_col1
    );
    vec3 w2 = evalRibbon(
      uv, z,
      4.4 + u_planning * 1.25,
      -1.02 * speedScale,
      2.1,
      baseAmp * 0.98,
      -0.24 + 0.15 * cos(u_time * 0.60) - planSwirl * 0.85,
      baseWidth * 0.92,
      u_col2
    );
    vec3 w3 = evalRibbon(
      uv, z,
      2.9 + u_planning * 1.65,
      1.52 * speedScale,
      4.2,
      baseAmp * 0.88,
      0.30 + 0.14 * sin(u_time * 0.68 + 1.0) + planSwirl * 0.7,
      baseWidth * 0.88,
      u_col3
    );
    vec3 w4 = evalRibbon(
      uv, z,
      5.4 + u_planning * 0.8,
      -1.35 * speedScale,
      1.05,
      baseAmp * 0.72,
      -0.12 * cos(u_time * 0.44) - planSwirl * 0.55,
      baseWidth * 0.76,
      mix(vec3(0.96, 0.98, 1.0), u_col1, 0.35)
    );

    float waveEnergy = 0.72 + u_planning * 0.24 + u_speaking * (0.28 + u_amp * 0.52);
    color += (w1 + w2 + w3 + w4) * waveEnergy;

    float centerGlow = exp(-r * r * 3.1) * (0.07 + u_planning * 0.08 + u_speaking * (0.14 + u_amp * 0.26));
    color += mix(u_col1, vec3(1.0), 0.30) * centerGlow;

    float fresnel = pow(1.0 - z, 2.35);
    float angle = atan(uv.y, uv.x);
    float orbitalShimmer = 0.5 + 0.5 * cos(angle - u_time * (3.8 + u_planning * 3.2));
    float rimIntensity = 0.54 + u_planning * (0.38 + 0.62 * pow(orbitalShimmer, 2.5)) + u_speaking * (0.28 + u_amp * 0.46);
    vec3 rimTint = mix(u_col3, vec3(0.98, 0.99, 1.0), 0.48);
    color += rimTint * fresnel * rimIntensity;

    vec3 lightDir = normalize(vec3(-0.42, 0.56, 0.72));
    float spec = pow(max(0.0, dot(normal, lightDir)), 28.0);
    float softSpec = pow(max(0.0, dot(normal, lightDir)), 6.0);
    color += vec3(1.0) * (spec * 0.44 + softSpec * 0.10);

    float bottomRim = pow(max(0.0, -uv.y), 2.4) * fresnel;
    color += u_col2 * bottomRim * 0.38;

    color = color / (color + vec3(0.88)) * 1.40;

    float alpha = sphereMask * (0.91 + 0.09 * fresnel);
    gl_FragColor = vec4(color * alpha, alpha);
  }
`;

function liftOrbColor(rgb: RgbColor, minLum = 0.52): [number, number, number] {
  let r = rgb[0] / 255;
  let g = rgb[1] / 255;
  let b = rgb[2] / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;

  if (lum < minLum) {
    const boost = minLum - lum;
    r = Math.min(1, r + boost * 0.88);
    g = Math.min(1, g + boost * 0.88);
    b = Math.min(1, b + boost * 0.94);
  }
  if (max - min < 0.08) {
    r = Math.min(1, r * 0.95 + 0.05);
    g = Math.min(1, g * 0.97 + 0.04);
    b = Math.min(1, b * 1.0 + 0.08);
  }
  return [r, g, b];
}

function blendVec3(
  a: [number, number, number],
  b: [number, number, number],
  t: number,
): [number, number, number] {
  return [
    a[0] * (1 - t) + b[0] * t,
    a[1] * (1 - t) + b[1] * t,
    a[2] * (1 - t) + b[2] * t,
  ];
}

function deriveOrbPalette(
  palette: BackdropPalette,
  voicePalette: readonly [string, string, string] | undefined,
  state: AzelmaOrbState,
  useVoicePaletteOnly: boolean,
): {
  col1: [number, number, number];
  col2: [number, number, number];
  col3: [number, number, number];
} {
  const voiceCols = voicePalette
    ? {
        col1: liftOrbColor(hexToRgbTuple(voicePalette[0]), 0.62),
        col2: liftOrbColor(hexToRgbTuple(voicePalette[1]), 0.50),
        col3: liftOrbColor(hexToRgbTuple(voicePalette[2]), 0.56),
      }
    : {
        col1: [0.90, 0.94, 1.0] as [number, number, number],
        col2: [0.58, 0.50, 0.98] as [number, number, number],
        col3: [0.36, 0.84, 0.98] as [number, number, number],
      };

  if (useVoicePaletteOnly || palette.source !== 'artwork') {
    return voiceCols;
  }

  const artCols = {
    col1: liftOrbColor(palette.accent, 0.62),
    col2: liftOrbColor(palette.colors[2] ?? palette.accent, 0.50),
    col3: liftOrbColor(palette.colors[3] ?? palette.colors[1] ?? palette.accent, 0.56),
  };

  // Speaking/planning leans strongly into the host voice's signature palette; idle harmonizes smoothly with cover art
  const voiceWeight = state === 'speaking' ? 0.85 : state === 'planning' ? 0.72 : 0.38;
  return {
    col1: blendVec3(artCols.col1, voiceCols.col1, voiceWeight),
    col2: blendVec3(artCols.col2, voiceCols.col2, voiceWeight),
    col3: blendVec3(artCols.col3, voiceCols.col3, voiceWeight),
  };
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

export const AzelmaOrb: React.FC<AzelmaOrbProps> = ({
  state,
  size = 'stage',
  palette,
  voicePalette,
  useVoicePaletteOnly = false,
  avatarUrl = null,
  hostDisplayName,
  voiceReady,
  disabled = false,
  interactive = true,
  showCaption = true,
  pulseBoost = 0,
  getVoiceAmplitude,
  onClick,
}) => {
  const cssSize = CSS_SIZE_BY_VARIANT[size];
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [orbMode, setOrbMode] = useState<'webgl' | 'css'>('webgl');
  const [shockwaveId, setShockwaveId] = useState(0);

  const stateRef = useRef<AzelmaOrbState>(state);
  const sizeRef = useRef<number>(cssSize);
  const paletteRef = useRef(deriveOrbPalette(palette, voicePalette, state, useVoicePaletteOnly));
  const ampReaderRef = useRef(getVoiceAmplitude);
  const pulseBoostRef = useRef(pulseBoost);
  const renderOnceRef = useRef<(() => void) | null>(null);

  stateRef.current = state;
  sizeRef.current = cssSize;
  paletteRef.current = deriveOrbPalette(palette, voicePalette, state, useVoicePaletteOnly);
  ampReaderRef.current = getVoiceAmplitude;
  pulseBoostRef.current = pulseBoost;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const gl = canvas.getContext('webgl', {
      alpha: true,
      antialias: false,
      depth: false,
      stencil: false,
      premultipliedAlpha: true,
      powerPreference: 'default',
    });

    if (!gl) {
      setOrbMode('css');
      return;
    }

    const vs = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER_SRC);
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER_SRC);
    if (!vs || !fs) {
      if (vs) gl.deleteShader(vs);
      if (fs) gl.deleteShader(fs);
      setOrbMode('css');
      return;
    }

    const program = gl.createProgram();
    if (!program) {
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      setOrbMode('css');
      return;
    }
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    gl.deleteShader(vs);
    gl.deleteShader(fs);

    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      gl.deleteProgram(program);
      setOrbMode('css');
      return;
    }

    const quadBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, quadBuffer);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
      gl.STATIC_DRAW,
    );

    const aPos = gl.getAttribLocation(program, 'a_pos');
    const uRes = gl.getUniformLocation(program, 'u_res');
    const uTime = gl.getUniformLocation(program, 'u_time');
    const uAmp = gl.getUniformLocation(program, 'u_amp');
    const uPlanning = gl.getUniformLocation(program, 'u_planning');
    const uSpeaking = gl.getUniformLocation(program, 'u_speaking');
    const uCol1 = gl.getUniformLocation(program, 'u_col1');
    const uCol2 = gl.getUniformLocation(program, 'u_col2');
    const uCol3 = gl.getUniformLocation(program, 'u_col3');

    gl.useProgram(program);
    gl.bindBuffer(gl.ARRAY_BUFFER, quadBuffer);
    gl.enableVertexAttribArray(aPos);
    gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);
    gl.clearColor(0, 0, 0, 0);

    let lastPx = 0;
    const syncCanvasSize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
      const px = Math.round(sizeRef.current * dpr);
      if (px !== lastPx || canvas.width !== px || canvas.height !== px) {
        lastPx = px;
        canvas.width = px;
        canvas.height = px;
        gl.viewport(0, 0, px, px);
      }
    };
    syncCanvasSize();

    let rafId = 0;
    let disposed = false;
    let startMs = performance.now();
    let smoothPlan = stateRef.current === 'planning' ? 1 : 0;
    let smoothSpeak = stateRef.current === 'speaking' ? 1 : 0;
    let smoothAmp = 0;
    let smoothC1 = [...paletteRef.current.col1] as [number, number, number];
    let smoothC2 = [...paletteRef.current.col2] as [number, number, number];
    let smoothC3 = [...paletteRef.current.col3] as [number, number, number];

    const reducedMotionMql = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    let reducedMotion = reducedMotionMql?.matches ?? false;

    const drawFrame = (nowMs: number, snapImmediate = false) => {
      if (disposed || gl.isContextLost()) return;
      syncCanvasSize();

      const curState = stateRef.current;
      const targetPlan = curState === 'planning' ? 1 : 0;
      const targetSpeak = curState === 'speaking' ? 1 : 0;
      const liveVoiceAmp = curState === 'speaking' ? ampReaderRef.current() : 0;
      const rawAmp = Math.min(1, Math.max(liveVoiceAmp, pulseBoostRef.current));
      const targetPalette = paletteRef.current;

      const lerpRate = snapImmediate ? 1 : 0.12;
      smoothPlan += (targetPlan - smoothPlan) * lerpRate;
      smoothSpeak += (targetSpeak - smoothSpeak) * lerpRate;
      smoothAmp += (rawAmp - smoothAmp) * (snapImmediate ? 1 : 0.24);

      const colRate = snapImmediate ? 1 : 0.08;
      for (let i = 0; i < 3; i++) {
        smoothC1[i] += (targetPalette.col1[i] - smoothC1[i]) * colRate;
        smoothC2[i] += (targetPalette.col2[i] - smoothC2[i]) * colRate;
        smoothC3[i] += (targetPalette.col3[i] - smoothC3[i]) * colRate;
      }

      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.uniform2f(uRes, canvas.width, canvas.height);
      gl.uniform1f(uTime, reducedMotion ? 1.85 : (nowMs - startMs) * 0.001);
      gl.uniform1f(uAmp, reducedMotion ? (targetSpeak ? 0.38 : 0) : smoothAmp);
      gl.uniform1f(uPlanning, smoothPlan);
      gl.uniform1f(uSpeaking, smoothSpeak);
      gl.uniform3f(uCol1, smoothC1[0], smoothC1[1], smoothC1[2]);
      gl.uniform3f(uCol2, smoothC2[0], smoothC2[1], smoothC2[2]);
      gl.uniform3f(uCol3, smoothC3[0], smoothC3[1], smoothC3[2]);

      gl.drawArrays(gl.TRIANGLES, 0, 6);
    };

    renderOnceRef.current = () => drawFrame(performance.now(), true);

    const stopLoop = () => {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
    };

    const tick = (nowMs: number) => {
      if (disposed || document.hidden || reducedMotion) {
        rafId = 0;
        return;
      }
      drawFrame(nowMs, false);
      rafId = requestAnimationFrame(tick);
    };

    const startLoop = () => {
      stopLoop();
      if (disposed || document.hidden) return;
      if (reducedMotion) {
        drawFrame(performance.now(), true);
        return;
      }
      rafId = requestAnimationFrame(tick);
    };

    const handleVisibility = () => {
      if (document.hidden) {
        stopLoop();
      } else {
        startMs = performance.now() - ((performance.now() - startMs) % 600_000);
        startLoop();
      }
    };

    const handleMotionChange = (ev: MediaQueryListEvent) => {
      reducedMotion = ev.matches;
      startLoop();
    };

    const handleContextLost = (ev: Event) => {
      ev.preventDefault();
      stopLoop();
      setOrbMode('css');
    };

    document.addEventListener('visibilitychange', handleVisibility);
    reducedMotionMql?.addEventListener?.('change', handleMotionChange);
    canvas.addEventListener('webglcontextlost', handleContextLost);

    setOrbMode('webgl');
    startLoop();

    return () => {
      disposed = true;
      renderOnceRef.current = null;
      stopLoop();
      document.removeEventListener('visibilitychange', handleVisibility);
      reducedMotionMql?.removeEventListener?.('change', handleMotionChange);
      canvas.removeEventListener('webglcontextlost', handleContextLost);
      gl.deleteBuffer(quadBuffer);
      gl.deleteProgram(program);
    };
  }, [cssSize]);

  useEffect(() => {
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      renderOnceRef.current?.();
    }
  }, [state, palette, voicePalette, useVoicePaletteOnly]);

  const statusText =
    state === 'speaking'
      ? 'On Air'
      : state === 'planning'
        ? 'Planning…'
        : hostDisplayName;

  const ariaLabel =
    state === 'speaking'
      ? `${hostDisplayName} is on air. Press to interrupt and shift the vibe (D)`
      : state === 'planning'
        ? `${hostDisplayName} is planning the next set. Press to cancel or re-shift (D)`
        : voiceReady
          ? `Shift station vibe with ${hostDisplayName} (D)`
          : 'Shift station vibe (D)';

  const cssPalette = deriveOrbPalette(palette, voicePalette, state, useVoicePaletteOnly);
  const cssVars = {
    '--orb-size': `${cssSize}px`,
    '--orb-c1': `${Math.round(cssPalette.col1[0] * 255)}, ${Math.round(cssPalette.col1[1] * 255)}, ${Math.round(cssPalette.col1[2] * 255)}`,
    '--orb-c2': `${Math.round(cssPalette.col2[0] * 255)}, ${Math.round(cssPalette.col2[1] * 255)}, ${Math.round(cssPalette.col2[2] * 255)}`,
    '--orb-c3': `${Math.round(cssPalette.col3[0] * 255)}, ${Math.round(cssPalette.col3[1] * 255)}, ${Math.round(cssPalette.col3[2] * 255)}`,
  } as React.CSSProperties;

  const orbVisual =
    orbMode === 'webgl' ? (
      <canvas
        ref={canvasRef}
        className="azelma-orb-canvas"
        width={cssSize * 2}
        height={cssSize * 2}
        aria-hidden="true"
      />
    ) : (
      <span className="azelma-orb-css-fallback" aria-hidden="true">
        <span className="azelma-orb-css-wave azelma-orb-css-wave-a" />
        <span className="azelma-orb-css-wave azelma-orb-css-wave-b" />
      </span>
    );

  const handleOrbClick = () => {
    if (disabled) return;
    setShockwaveId((id) => id + 1);
    onClick?.();
  };

  return (
    <div className={`azelma-orb-wrap size-${size}`} style={cssVars}>
      <div className={`azelma-orb-shell size-${size} state-${state}`}>
        <span className={`azelma-orb-halo size-${size} state-${state}`} aria-hidden="true" />
        {shockwaveId > 0 && (
          <span
            key={shockwaveId}
            className="azelma-orb-shockwave"
            aria-hidden="true"
            data-orb-shockwave="true"
            onAnimationEnd={() => setShockwaveId(0)}
          />
        )}
        {interactive ? (
          <button
            type="button"
            className={`azelma-orb-btn size-${size} state-${state}`}
            data-dj-orb="true"
            data-orb-size={size}
            data-orb-state={state}
            data-orb-mode={orbMode}
            aria-label={ariaLabel}
            title={ariaLabel}
            disabled={disabled}
            onClick={handleOrbClick}
          >
            {orbVisual}
          </button>
        ) : (
          <div
            className={`azelma-orb-btn azelma-orb-display size-${size} state-${state}`}
            data-hero-orb="true"
            data-orb-size={size}
            data-orb-state={state}
            data-orb-mode={orbMode}
            aria-hidden="true"
          >
            {orbVisual}
          </div>
        )}
        {avatarUrl && size === 'stage' && (
          <span
            className={`azelma-orb-avatar-badge state-${state}`}
            aria-hidden="true"
          >
            <img src={avatarUrl} alt="" width={20} height={20} decoding="async" />
          </span>
        )}
      </div>
      {showCaption && (
        <span className={`azelma-orb-caption state-${state}`} aria-live="polite">
          {statusText}
        </span>
      )}
    </div>
  );
};
