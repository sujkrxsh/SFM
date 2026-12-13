import React, { useId } from 'react';

interface SfmLogoProps {
  size?: number;
  className?: string;
}

/**
 * Reusable SFM waveform-orb emblem matching `build/icon.svg` and the README brand mark.
 */
export const SfmLogo: React.FC<SfmLogoProps> = ({ size = 20, className }) => {
  const uid = useId().replace(/:/g, '');
  const orbFillId = `sfmOrbFill-${uid}`;
  const waveId = `sfmWave-${uid}`;
  const ringId = `sfmRing-${uid}`;
  const auraId = `sfmAura-${uid}`;

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 512 512"
      fill="none"
      aria-hidden="true"
      className={className ? `sfm-logo-mark ${className}` : 'sfm-logo-mark'}
    >
      <defs>
        <radialGradient id={orbFillId} cx="38%" cy="32%" r="68%">
          <stop offset="0%" stopColor="#8BE9FF" />
          <stop offset="42%" stopColor="#5B8CFF" />
          <stop offset="78%" stopColor="#6F3BFF" />
          <stop offset="100%" stopColor="#141326" />
        </radialGradient>
        <linearGradient id={waveId} x1="92" y1="256" x2="420" y2="256" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#7EE8FA" />
          <stop offset="50%" stopColor="#FFFFFF" />
          <stop offset="100%" stopColor="#C084FC" />
        </linearGradient>
        <linearGradient id={ringId} x1="68" y1="68" x2="444" y2="444" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.72" />
          <stop offset="100%" stopColor="#8B5CF6" stopOpacity="0.34" />
        </linearGradient>
        <radialGradient id={auraId} cx="50%" cy="50%" r="50%">
          <stop offset="72%" stopColor="#6366F1" stopOpacity="0.24" />
          <stop offset="100%" stopColor="#6366F1" stopOpacity="0" />
        </radialGradient>
      </defs>

      <circle cx="256" cy="256" r="236" fill={`url(#${auraId})`} />
      <circle cx="256" cy="256" r="222" stroke="#818CF8" strokeOpacity="0.32" strokeWidth="6" />
      <circle cx="256" cy="256" r="196" fill={`url(#${orbFillId})`} />
      <circle cx="256" cy="256" r="196" stroke={`url(#${ringId})`} strokeWidth="10" />
      <path
        d="M96 256 C134 192, 174 320, 212 256 C238 212, 264 162, 288 256 C314 334, 354 192, 416 256"
        stroke={`url(#${waveId})`}
        strokeWidth="18"
        strokeLinecap="round"
        strokeLinejoin="round"
        fill="none"
      />
      <path
        d="M110 270 C156 302, 194 218, 244 264 C290 302, 342 232, 404 264"
        stroke="#E0F2FE"
        strokeOpacity="0.6"
        strokeWidth="9.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        fill="none"
      />
    </svg>
  );
};
