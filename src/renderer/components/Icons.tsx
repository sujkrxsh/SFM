import React from 'react';

interface IconProps {
  size?: number;
  className?: string;
}

export const PlayIcon: React.FC<IconProps> = ({ size = 22, className }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className={className}>
    <path d="M7.6 4.85c-.9-.54-2.1.1-2.1 1.15v12c0 1.05 1.2 1.69 2.1 1.15l10.2-6a1.33 1.33 0 0 0 0-2.3l-10.2-6Z" />
  </svg>
);

export const PauseIcon: React.FC<IconProps> = ({ size = 22, className }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className={className}>
    <rect x="6.5" y="4.5" width="4" height="15" rx="1.4" />
    <rect x="13.5" y="4.5" width="4" height="15" rx="1.4" />
  </svg>
);

export const PreviousIcon: React.FC<IconProps> = ({ size = 22, className }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className={className}>
    <path d="M5.5 5.25a1.25 1.25 0 0 1 2.5 0v5.14l9.05-5.32c.92-.54 2.1.12 2.1 1.18v11.5c0 1.06-1.18 1.72-2.1 1.18L8 13.61v5.14a1.25 1.25 0 1 1-2.5 0V5.25Z" />
  </svg>
);

export const NextIcon: React.FC<IconProps> = ({ size = 22, className }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className={className}>
    <path d="M18.5 5.25a1.25 1.25 0 1 0-2.5 0v5.14L6.95 5.07c-.92-.54-2.1.12-2.1 1.18v11.5c0 1.06 1.18 1.72 2.1 1.18L16 13.61v5.14a1.25 1.25 0 1 0 2.5 0V5.25Z" />
  </svg>
);

export const LyricsIcon: React.FC<IconProps> = ({ size = 18, className }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
    <path d="M5 4h14a2 2 0 0 1 2 2v9.5a2 2 0 0 1-2 2h-6.5L8 21v-3.5H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z" />
    <path d="M7.5 9.2h9" />
    <path d="M7.5 13h5.5" />
  </svg>
);

export const QueueIcon: React.FC<IconProps> = ({ size = 18, className }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" aria-hidden="true" className={className}>
    <path d="M4.5 6.5h15" />
    <path d="M4.5 12h15" />
    <path d="M4.5 17.5h10" />
  </svg>
);

export const VolumeIcon: React.FC<IconProps & { muted?: boolean; level?: number }> = ({
  size = 16,
  muted = false,
  level = 0.85,
  className,
}) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
    <path d="M11 5.5 6.5 9.2H3.5a1 1 0 0 0-1 1v3.6a1 1 0 0 0 1 1h3L11 18.5V5.5Z" fill="currentColor" stroke="none" />
    {muted || level <= 0.01 ? (
      <>
        <path d="m15.5 9.5 5 5" />
        <path d="m20.5 9.5-5 5" />
      </>
    ) : (
      <>
        <path d="M15 9.2a4 4 0 0 1 0 5.6" />
        {level > 0.45 && <path d="M17.8 6.5a7.8 7.8 0 0 1 0 11" />}
      </>
    )}
  </svg>
);

export const WaveformGlyph: React.FC<{ active?: boolean; className?: string }> = ({
  active = false,
  className,
}) => (
  <span className={`waveform-glyph ${active ? 'active' : ''} ${className ?? ''}`} aria-hidden="true">
    <span />
    <span />
    <span />
  </span>
);

export const SettingsGearIcon: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
    <circle cx="12" cy="12" r="3.2" />
    <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.08a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.08a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z" />
  </svg>
);

export const CloseIcon: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" aria-hidden="true" className={className}>
    <path d="M4 4l8 8M12 4l-8 8" />
  </svg>
);

export const MinimizeIcon: React.FC<IconProps> = ({ size = 12, className }) => (
  <svg width={size} height={size} viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" aria-hidden="true" className={className}>
    <path d="M2 6h8" />
  </svg>
);

export const MaximizeIcon: React.FC<IconProps & { maximized?: boolean }> = ({
  size = 12,
  maximized = false,
  className,
}) => (
  <svg width={size} height={size} viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.25" aria-hidden="true" className={className}>
    {maximized ? (
      <>
        <rect x="2" y="3.5" width="6.5" height="6.5" rx="1" />
        <path d="M4 3.5V2.5a1 1 0 0 1 1-1h4.5a1 1 0 0 1 1 1V7a1 1 0 0 1-1 1H8.5" />
      </>
    ) : (
      <rect x="2" y="2" width="8" height="8" rx="1.2" />
    )}
  </svg>
);

export const MusicNoteIcon: React.FC<IconProps> = ({ size = 34, className }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
    <path d="M9 18V5.6l10-2V16" />
    <circle cx="6.5" cy="18" r="2.5" />
    <circle cx="16.5" cy="16" r="2.5" />
  </svg>
);

export const SearchIcon: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true" className={className}>
    <circle cx="11" cy="11" r="7" />
    <path d="m20 20-3.5-3.5" />
  </svg>
);

export const ArrowUpIcon: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
    <path d="M12 19V5" />
    <path d="m6 11 6-6 6 6" />
  </svg>
);

export const FolderIcon: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
    <path d="M3 7a2 2 0 0 1 2-2h4.2l2 2.2H19a2 2 0 0 1 2 2V18a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z" />
  </svg>
);

export const ChevronLeftIcon: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
    <path d="m15 18-6-6 6-6" />
  </svg>
);

export const ShuffleIcon: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
    <path d="M16 3h5v5" />
    <path d="M4 20 21 3" />
    <path d="M21 16v5h-5" />
    <path d="M15 15l6 6" />
    <path d="M4 4l5 5" />
  </svg>
);
