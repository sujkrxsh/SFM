import React from 'react';
import { CloseIcon, MaximizeIcon, MinimizeIcon } from './Icons';
import { ModeSwitcher, type AppViewMode } from './ModeSwitcher';
import { SfmLogo } from './SfmLogo';

interface TitleBarProps {
  isMaximized: boolean;
  scanStatusText: string | null;
  pinned?: boolean;
  showModeSwitcher?: boolean;
  viewMode?: AppViewMode;
  musicOnly?: boolean;
  onChangeViewMode?: (mode: AppViewMode) => void;
  onOpenHelp: () => void;
}

export const TitleBar: React.FC<TitleBarProps> = ({
  isMaximized,
  scanStatusText,
  pinned = false,
  showModeSwitcher = false,
  viewMode = 'dj',
  musicOnly = false,
  onChangeViewMode,
  onOpenHelp,
}) => {
  return (
    <div className={`titlebar-hover-zone ${pinned ? 'pinned' : ''}`}>
      <header className={`titlebar ${pinned ? 'pinned' : ''}`}>
        <div className="titlebar-brand">
          <SfmLogo size={17} />
          <span translate="no">SFM</span>
          {scanStatusText && <span className="titlebar-status">{scanStatusText}</span>}
        </div>

        {showModeSwitcher && onChangeViewMode && (
          <div className="titlebar-center">
            <ModeSwitcher
              mode={viewMode}
              musicOnly={musicOnly}
              onChangeMode={onChangeViewMode}
            />
          </div>
        )}

        <div className="titlebar-controls" role="group" aria-label="Window controls">
          <button
            type="button"
            className="titlebar-btn titlebar-help-btn"
            aria-label="Open Help and Model Guide (F1)"
            title="Help & Model Guide (F1)"
            data-open-help="true"
            onClick={onOpenHelp}
          >
            ?
          </button>
          <button
            type="button"
            className="titlebar-btn"
            aria-label="Minimize window"
            onClick={() => void window.sfm.window.minimize()}
          >
            <MinimizeIcon />
          </button>
          <button
            type="button"
            className="titlebar-btn"
            aria-label={isMaximized ? 'Restore window' : 'Maximize window'}
            onClick={() => void window.sfm.window.maximizeToggle()}
          >
            <MaximizeIcon maximized={isMaximized} />
          </button>
          <button
            type="button"
            className="titlebar-btn close"
            aria-label="Close window"
            onClick={() => void window.sfm.window.close()}
          >
            <CloseIcon size={12} />
          </button>
        </div>
      </header>
    </div>
  );
};
