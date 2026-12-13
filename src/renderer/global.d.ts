import type { SfmApi } from '../shared/ipc';

declare global {
  interface Window {
    sfm: SfmApi;
  }
}

export {};
