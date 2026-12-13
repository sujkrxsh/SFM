import React from 'react';
import type { LibraryRoot } from '../../shared/types';

interface MissingRootsBannerProps {
  missingRoots: LibraryRoot[];
  onRelocate: (rootId: number) => void;
  onRemove: (rootId: number) => void;
}

export const MissingRootsBanner: React.FC<MissingRootsBannerProps> = ({
  missingRoots,
  onRelocate,
  onRemove,
}) => {
  if (missingRoots.length === 0) return null;

  return (
    <div className="missing-banner" role="alert">
      {missingRoots.map((root) => (
        <React.Fragment key={root.id}>
          <span className="missing-banner-text">
            Folder unavailable: <strong>{root.displayName}</strong>. Your listening history is
            preserved.
          </span>
          <div className="missing-banner-actions">
            <button
              type="button"
              className="btn-sheet-sm"
              onClick={() => onRelocate(root.id)}
            >
              Relocate
            </button>
            <button
              type="button"
              className="btn-sheet-sm btn-sheet-danger"
              onClick={() => onRemove(root.id)}
            >
              Remove
            </button>
          </div>
        </React.Fragment>
      ))}
    </div>
  );
};
