import React from 'react';

interface CrossfadeIconProps {
  /** Boolean toggle selecting between slot A (false) and slot B (true). */
  active: boolean;
  iconA: React.ReactNode;
  iconB: React.ReactNode;
  size?: number;
}

/**
 * Rule 16 (Overlap old & new states) + Rule 18 (Crossfade icons + blur) + Rule 15 (20% shorter exits):
 * Smoothly overlaps and crossfades two icons with a subtle 2px Gaussian blur and 0.95 scale shift
 * rather than hard-swapping them.
 */
export const CrossfadeIcon: React.FC<CrossfadeIconProps> = ({
  active,
  iconA,
  iconB,
  size = 24,
}) => {
  return (
    <span
      className="crossfade-icon-wrap"
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      <span className={`crossfade-icon-slot ${!active ? 'visible' : 'hidden'}`}>{iconA}</span>
      <span className={`crossfade-icon-slot ${active ? 'visible' : 'hidden'}`}>{iconB}</span>
    </span>
  );
};
