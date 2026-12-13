import React, { useEffect, useRef, useState } from 'react';
import { CloseIcon } from './Icons';
import { SfmLogo } from './SfmLogo';

export type HelpTabId = 'llm' | 'speech' | 'storage' | 'troubleshooting';

export interface HelpModalProps {
  open: boolean;
  initialTab?: HelpTabId;
  modelsDir?: string;
  voicesDir?: string;
  onClose: () => void;
}

export const HelpModal: React.FC<HelpModalProps> = ({
  open,
  initialTab = 'llm',
  modelsDir,
  voicesDir,
  onClose,
}) => {
  const [activeTab, setActiveTab] = useState<HelpTabId>(initialTab);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (open) {
      setActiveTab(initialTab);
      closeBtnRef.current?.focus();
    }
  }, [open, initialTab]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="help-modal-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <section
        className="help-modal-card"
        role="dialog"
        aria-modal="true"
        aria-label="SFM Help and Model Guide"
        data-help-modal="true"
      >
        <header className="help-modal-header">
          <div className="help-modal-brand-head">
            <SfmLogo size={26} />
            <div>
              <h2 className="help-modal-title">SFM Model Guide &amp; Help</h2>
              <p className="help-modal-sub">
                22 built-in local female &amp; male host voices + Bring-Your-Own local GGUF LLM —
                100% private, zero cloud accounts.
              </p>
            </div>
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            className="icon-circle-btn"
            aria-label="Close Help"
            data-help-close="true"
            onClick={onClose}
          >
            <CloseIcon size={13} />
          </button>
        </header>

        <div className="help-tabs" role="tablist" aria-label="Help topics">
          {(
            [
              ['llm', 'Choosing an LLM'],
              ['speech', 'Speech Models'],
              ['storage', 'Storage & Privacy'],
              ['troubleshooting', 'Troubleshooting & Keys'],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={activeTab === id}
              className={`help-tab-btn ${activeTab === id ? 'active' : ''}`}
              onClick={() => setActiveTab(id)}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="help-modal-body" role="tabpanel">
          {activeTab === 'llm' && (
            <div className="help-section">
              <h3>What LLM format does SFM use?</h3>
              <p>
                SFM runs any standard <strong>instruction-tuned GGUF model (<code>.gguf</code>)</strong>{' '}
                locally via <code>llama.cpp</code>. Because SFM spawns an ephemeral worker that exits
                immediately after planning a set, idle VRAM and RAM return to <strong>0 MB</strong>{' '}
                while your music plays.
              </p>

              <h3>Recommended size for your hardware</h3>
              <div className="help-table-wrap">
                <table className="help-table">
                  <thead>
                    <tr>
                      <th>Your Hardware</th>
                      <th>Model Size</th>
                      <th>Quantization</th>
                      <th>Typical File Size</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr>
                      <td>8 GB RAM / Integrated GPU</td>
                      <td>1B – 3B instruct</td>
                      <td><code>Q4_K_M</code></td>
                      <td>~1.0 – 2.2 GB</td>
                    </tr>
                    <tr>
                      <td>16 GB RAM or 6–8 GB VRAM</td>
                      <td>3B – 7B instruct</td>
                      <td><code>Q4_K_M</code> / <code>Q5_K_M</code></td>
                      <td>~2.5 – 5.2 GB</td>
                    </tr>
                    <tr>
                      <td>32 GB RAM or 12 GB+ VRAM</td>
                      <td>7B – 14B instruct</td>
                      <td><code>Q4_K_M</code> – <code>Q8_0</code></td>
                      <td>~5.0 – 10 GB</td>
                    </tr>
                  </tbody>
                </table>
              </div>

              <h3>Popular open GGUF model families</h3>
              <ul className="help-list">
                <li>
                  <strong>Gemma Instruct (GGUF):</strong> strong creative tone and concise radio
                  transitions; SFM automatically applies Gemma chat formatting when detected.
                </li>
                <li>
                  <strong>Qwen Instruct (GGUF):</strong> fast structured JSON curation with low
                  latency on both CPU and GPU.
                </li>
                <li>
                  <strong>Llama 3.x / Mistral / Phi Instruct (GGUF):</strong> any chat-tuned GGUF
                  with an embedded chat template works out of the box via SFM&apos;s automatic
                  template detection.
                </li>
              </ul>

              <p className="help-callout">
                <strong>Tip:</strong> Look for files ending in <code>-Q4_K_M.gguf</code> (single
                file, not multi-part split shards) from trusted open-weight repositories or your
                existing local model manager (LM Studio, llama.cpp, etc.), then drag and drop the{' '}
                <code>.gguf</code> file directly into SFM.
              </p>
            </div>
          )}

          {activeTab === 'speech' && (
            <div className="help-section">
              <h3>22 downloadable local host voices + custom voice import</h3>
              <p>
                Zero voice weights are bundled inside the SFM installer. Click{' '}
                <strong>Download</strong> on any of the <strong>12 female and 10 male</strong>{' '}
                curated voices to fetch assets directly from their official upstream releases into
                SFM&apos;s local cache, or import your own custom voice files in Onboarding or
                Settings.
              </p>

              <div className="help-cards-grid">
                <div className="help-info-card">
                  <h4>Pocket TTS (8 Voices)</h4>
                  <p className="help-badge-line">
                    <code>24 kHz</code> · Calm (<code>0.66</code>) / Expressive (<code>0.78</code>)
                  </p>
                  <p>
                    <strong>Female (5):</strong> Azelma, Alba, Fantine, Cosette, Eponine.{' '}
                    <strong>Male (3):</strong> Marius, Javert, Jean. Clicking{' '}
                    <strong>Download</strong> fetches each <code>.safetensors</code> preset directly
                    from Kyutai&apos;s official Hugging Face repo into{' '}
                    <code>%APPDATA%\SFM\voices\pocket\</code>.
                  </p>
                </div>

                <div className="help-info-card">
                  <h4>Kokoro-82M ONNX (14 Voices)</h4>
                  <p className="help-badge-line">
                    Apache 2.0 · <code>24 kHz</code> · Low-RAM ONNX (no PyTorch)
                  </p>
                  <p>
                    <strong>Female (7):</strong> Velvet (60/40 blend), Nicole, Heart, Bella, Sky,
                    Emma, Isabella. <strong>Male (7):</strong> Midnight (55/45 blend), Michael,
                    Onyx, Fenrir, Echo, George, Daniel. Clicking <strong>Download</strong> once
                    fetches <code>kokoro-v1.0.onnx</code> + <code>voices-v1.0.bin</code> from the
                    official GitHub release and unlocks all 14 voices offline.
                  </p>
                </div>
              </div>

              <h3>Custom local voice import &amp; cache management</h3>
              <p>
                Drag and drop (or click <strong>Import Voice</strong>) with a <code>.wav</code>{' '}
                reference clip, a Pocket <code>.safetensors</code> state, a custom Kokoro{' '}
                <code>.onnx</code> + <code>.bin</code> pair, or a <code>.zip</code> voice archive.
                Custom voices appear under the <strong>Custom</strong> tab and stay local inside{' '}
                <code>%APPDATA%\SFM\voices\custom\</code>. You can reclaim disk space anytime via{' '}
                <strong>Clear Voice Cache</strong> in Settings.
              </p>

              <h3>Music-Only mode &amp; Python sidecar</h3>
              <p>
                Host speech runs inside an isolated loopback-only Python 3.10+ sidecar. When running
                Kokoro voices, PyTorch is never loaded (<code>torch_loaded: false</code>). If you
                prefer pure music playback, skip voice setup completely — SFM launches straight into
                your full Albums &amp; Tracks library with zero sidecar RAM.
              </p>
            </div>
          )}

          {activeTab === 'storage' && (
            <div className="help-section">
              <h3>Managed local model copies</h3>
              <p>
                When you drag and drop (or browse for) an LLM or speech model during onboarding or
                in Settings, <strong>SFM copies the file into its own managed app directory</strong>{' '}
                and verifies its SHA-256 checksum. You can safely move or delete the original file
                from your Downloads folder without breaking SFM.
              </p>

              {(modelsDir || voicesDir) && (
                <div className="help-paths-box">
                  {modelsDir && (
                    <div>
                      <span className="help-path-label">SFM LLM Directory</span>
                      <code className="help-path-val">{modelsDir}</code>
                    </div>
                  )}
                  {voicesDir && (
                    <div>
                      <span className="help-path-label">SFM Speech Directory</span>
                      <code className="help-path-val">{voicesDir}</code>
                    </div>
                  )}
                </div>
              )}

              <h3>Privacy &amp; library safety</h3>
              <ul className="help-list">
                <li>
                  <strong>Read-only music folders:</strong> SFM only scans folders you explicitly
                  approve and never modifies, moves, or overwrites your audio files, tags, or
                  animated artwork inside your music folders (animated covers live strictly in{' '}
                  <code>%APPDATA%\SFM\animated-artwork\</code>).
                </li>
                <li>
                  <strong>Zero cloud uploads:</strong> Your library metadata, lyrics, models, and
                  listening history never leave your computer.
                </li>
                <li>
                  <strong>Playback first:</strong> Clicking any song starts music immediately
                  without waiting for AI curation or speech generation.
                </li>
              </ul>
            </div>
          )}

          {activeTab === 'troubleshooting' && (
            <div className="help-section">
              <h3>Common initiation errors &amp; quick fixes</h3>
              <ul className="help-list">
                <li>
                  <strong>Invalid GGUF header / wrong format:</strong> Ensure the file ends in{' '}
                  <code>.gguf</code> and finished downloading completely (not a partial download or
                  PyTorch <code>.safetensors</code> weight).
                </li>
                <li>
                  <strong>Out of memory (RAM/VRAM):</strong> Remove the model in Settings and drop a
                  smaller <code>Q4_K_M</code> GGUF (2B–4B fits comfortably on most laptops).
                </li>
                <li>
                  <strong>Voice setup / Python sidecar notice:</strong> Ensure{' '}
                  <code>sidecar/.venv</code> has <code>sidecar/requirements.txt</code> installed,
                  then click <strong>Setup</strong> on any Pocket or Kokoro voice — or continue
                  using SFM in Music-Only mode.
                </li>
                <li>
                  <strong>Disk space error during copy:</strong> Copying large GGUFs requires free
                  space on your system drive equal to the model size.
                </li>
              </ul>

              <h3>Keyboard shortcuts</h3>
              <div className="help-shortcuts-grid">
                <div><kbd>Space</kbd> Play / Pause</div>
                <div><kbd>←</kbd> / <kbd>→</kbd> Seek ±5 s</div>
                <div><kbd>Shift</kbd> + <kbd>←</kbd> / <kbd>→</kbd> Previous / Next</div>
                <div><kbd>↑</kbd> / <kbd>↓</kbd> Volume ±5%</div>
                <div><kbd>M</kbd> Mute / Unmute</div>
                <div><kbd>Q</kbd> Toggle Up Next &amp; Library</div>
                <div><kbd>D</kbd> Shift Station Vibe</div>
                <div><kbd>1</kbd> / <kbd>2</kbd> / <kbd>3</kbd> DJ Mode / Albums / Tracks</div>
                <div><kbd>F1</kbd> Open Help &amp; Model Guide</div>
                <div><kbd>Esc</kbd> Close open drawer / modal</div>
              </div>
            </div>
          )}
        </div>

        <footer className="help-modal-footer">
          <span className="help-footer-note">SFM · Local-First Desktop Radio</span>
          <button type="button" className="btn-sheet-primary" onClick={onClose}>
            Done
          </button>
        </footer>
      </section>
    </div>
  );
};
