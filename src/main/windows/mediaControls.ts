import { BrowserWindow, globalShortcut, nativeImage, type NativeImage } from 'electron';
import type { MediaKeyAction } from '../../shared/types';

function createBitmapIcon(drawPixel: (x: number, y: number, size: number) => boolean): NativeImage {
  const size = 16;
  const buf = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      if (drawPixel(x, y, size)) {
        // BGRA white icon for Windows taskbar thumbnail toolbar
        buf[idx] = 245;
        buf[idx + 1] = 245;
        buf[idx + 2] = 245;
        buf[idx + 3] = 255;
      } else {
        buf[idx] = 0;
        buf[idx + 1] = 0;
        buf[idx + 2] = 0;
        buf[idx + 3] = 0;
      }
    }
  }
  return nativeImage.createFromBitmap(buf, { width: size, height: size });
}

function makePrevIcon(): NativeImage {
  return createBitmapIcon((x, y) => {
    if (x >= 2 && x <= 4 && y >= 3 && y <= 12) return true;
    if (x >= 5 && x <= 13) {
      const distFromMid = Math.abs(y - 7.5);
      return distFromMid <= (x - 5) * 0.6;
    }
    return false;
  });
}

function makeNextIcon(): NativeImage {
  return createBitmapIcon((x, y) => {
    if (x >= 11 && x <= 13 && y >= 3 && y <= 12) return true;
    if (x >= 2 && x <= 10) {
      const distFromMid = Math.abs(y - 7.5);
      return distFromMid <= (10 - x) * 0.6;
    }
    return false;
  });
}

function makePlayIcon(): NativeImage {
  return createBitmapIcon((x, y) => {
    if (x >= 4 && x <= 13) {
      const distFromMid = Math.abs(y - 7.5);
      return distFromMid <= (13 - x) * 0.58;
    }
    return false;
  });
}

function makePauseIcon(): NativeImage {
  return createBitmapIcon(
    (x, y) => ((x >= 4 && x <= 6) || (x >= 9 && x <= 11)) && y >= 3 && y <= 12,
  );
}

const SHORTCUT_MAP: ReadonlyArray<{ accelerator: string; action: MediaKeyAction }> = [
  { accelerator: 'MediaPlayPause', action: 'play-pause' },
  { accelerator: 'MediaNextTrack', action: 'next' },
  { accelerator: 'MediaPreviousTrack', action: 'previous' },
  { accelerator: 'MediaStop', action: 'stop' },
];

export class WindowsMediaControls {
  private readonly registeredAccelerators: string[] = [];
  private readonly icons: {
    prev: NativeImage;
    next: NativeImage;
    play: NativeImage;
    pause: NativeImage;
  };
  private thumbarSupported = false;

  constructor(private readonly onAction: (action: MediaKeyAction) => void) {
    this.icons = {
      prev: makePrevIcon(),
      next: makeNextIcon(),
      play: makePlayIcon(),
      pause: makePauseIcon(),
    };
  }

  registerGlobalMediaKeys(): string[] {
    this.unregisterGlobalMediaKeys();
    for (const item of SHORTCUT_MAP) {
      try {
        const ok = globalShortcut.register(item.accelerator, () => {
          this.onAction(item.action);
        });
        if (ok) {
          this.registeredAccelerators.push(item.accelerator);
        }
      } catch {
        // Shortcut may already be owned by another application; continue safely
      }
    }
    return [...this.registeredAccelerators];
  }

  unregisterGlobalMediaKeys(): void {
    for (const acc of this.registeredAccelerators) {
      try {
        globalShortcut.unregister(acc);
      } catch {
        // ignore
      }
    }
    this.registeredAccelerators.length = 0;
  }

  getRegisteredAccelerators(): string[] {
    return [...this.registeredAccelerators];
  }

  isThumbarSupported(): boolean {
    return this.thumbarSupported;
  }

  updateThumbarButtons(win: BrowserWindow | null, isPlaying: boolean, hasTrack: boolean): boolean {
    if (!win || win.isDestroyed() || process.platform !== 'win32') {
      return false;
    }

    const flags = hasTrack ? [] : (['disabled'] as const);
    try {
      const ok = win.setThumbarButtons([
        {
          tooltip: 'Previous Track',
          icon: this.icons.prev,
          flags: [...flags],
          click: () => this.onAction('previous'),
        },
        {
          tooltip: isPlaying ? 'Pause' : 'Play',
          icon: isPlaying ? this.icons.pause : this.icons.play,
          flags: [...flags],
          click: () => this.onAction('play-pause'),
        },
        {
          tooltip: 'Next Track',
          icon: this.icons.next,
          flags: [...flags],
          click: () => this.onAction('next'),
        },
      ]);
      this.thumbarSupported = ok;
      return ok;
    } catch {
      return false;
    }
  }
}
