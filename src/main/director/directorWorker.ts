/**
 * Ephemeral Electron UtilityProcess worker for local GGUF planning (`node-llama-cpp@3.22.4`).
 *
 * Applies all Phase 0 Spike 3 + Gemma 4 E4B lock-ins:
 * - Gemma4ChatWrapper({ reasoning: false }) for Gemma 4 E4B/E2B; QwenChatWrapper({ thoughts: 'discourage' }) for Qwen3.5.
 * - Explicitly pins contextSize: 4096 for Gemma 4 E4B (keeping KV cache ~0.1 GB inside 8 GB VRAM).
 * - Autoregressive compact GBNF ordering: curator_note -> block_vibe -> tracks -> intro_script -> inferred_tags.
 * - Parses raw JSON via `JSON.parse()` (never `grammar.parse()`, avoiding the `anyOf` bug).
 * - Disposes context/model/llama in `finally` and exits immediately (`process.exit(0)`) for 0 MB idle RAM/VRAM.
 */

import {
  Gemma4ChatWrapper,
  getLlama,
  LlamaChatSession,
  QwenChatWrapper,
  type Llama,
  type LlamaContext,
  type LlamaModel,
} from 'node-llama-cpp';
import type {
  DirectorModelTier,
  DirectorPlanMode,
  DirectorWrapperKind,
  SessionTrackFeedback,
} from '../../shared/director';
import type { CompactCandidate } from './candidateSelector';
import { formatCandidateTable } from './candidateSelector';
import {
  buildDirectorGbnf,
  clampDirectorTrackCount,
  computeDirectorMaxTokens,
} from './directorGrammar';

export interface WorkerArtistMixContext {
  artistName: string;
  matchedCount: number;
  targetCount: number;
  pinnedTrackIds?: number[];
}

export interface WorkerPlanInput {
  kind?: 'single';
  requestId: string;
  modelPath: string;
  wrapper: DirectorWrapperKind;
  tier: DirectorModelTier;
  mode: DirectorPlanMode;
  targetTrackCount?: number;
  seedTrack: {
    id: number;
    title: string;
    artist: string;
    album: string;
    genre: string;
    folderFile: string;
    composer?: string;
    year?: number | null;
    lyricSnippet?: string;
    introFloorDb?: number | null;
  } | null;
  moodPrompt: string;
  userRequestText?: string;
  artistMixContext?: WorkerArtistMixContext | null;
  outgoingRelationshipHint?: string;
  previousVibe: string;
  localClockLabel?: string;
  sessionHistory?: SessionTrackFeedback[];
  recentHostLines?: string[];
  candidates: CompactCandidate[];
  avoidVibes?: string[];
}

export interface WorkerBatchJob {
  index: number;
  total: number;
  mode: DirectorPlanMode;
  targetTrackCount?: number;
  moodPrompt: string;
  previousVibe: string;
  localClockLabel?: string;
  candidates: CompactCandidate[];
  avoidVibes?: string[];
  recentHostLines?: string[];
}

export interface WorkerBatchInput {
  kind: 'batch';
  requestId: string;
  modelPath: string;
  wrapper: DirectorWrapperKind;
  tier: DirectorModelTier;
  jobs: WorkerBatchJob[];
}

export interface WorkerProbeInput {
  kind: 'probe';
  requestId: string;
}

export interface WorkerProbeOutput {
  type: 'probe_result';
  requestId: string;
  ok: boolean;
  gpuDetected: string | null;
  error: string | null;
}

export interface WorkerBatchItemMessage {
  type: 'batch_item';
  requestId: string;
  index: number;
  total: number;
  ok: boolean;
  rawPlan: unknown | null;
  gpuDetected: string | null;
  loadMs: number | null;
  generateMs: number | null;
  error: string | null;
}

export interface WorkerBatchDoneMessage {
  type: 'batch_done';
  requestId: string;
  ok: boolean;
  completedCount: number;
  gpuDetected: string | null;
  peakRssMb: number;
  error: string | null;
}

export type WorkerBatchMessage = WorkerBatchItemMessage | WorkerBatchDoneMessage;

export interface WorkerPlanOutput {
  requestId: string;
  ok: boolean;
  rawPlan: unknown | null;
  gpuDetected: string | null;
  loadMs: number | null;
  generateMs: number | null;
  peakRssMb: number;
  error: string | null;
}

export interface WorkerSamplingConfig {
  temperature: number;
  topP: number;
  topK?: number;
  repeatPenalty: {
    penalty: number;
    lastTokens: number;
  };
}

/**
 * Resolves explicit context window size by model tier:
 * - `standard` / `large` models: 4096 tokens (keeps KV cache lean on 8 GB+ GPUs).
 * - `compact` models: 2048 tokens for focused 48-64 track menus (3072 if > 60 candidates).
 */
export function resolveWorkerContextSize(
  wrapper: DirectorWrapperKind,
  tier: DirectorModelTier,
  candidateCount: number,
): number {
  if (tier === 'standard' || tier === 'large' || wrapper === 'gemma4') {
    return 4096;
  }
  return candidateCount > 60 ? 3072 : 2048;
}

/**
 * Resolves model-family sampling parameters:
 * - Gemma 4: temperature 0.9, topP 0.95, topK 64, mild repeatPenalty 1.08.
 * - Qwen3.5: temperature 0.78, topP 0.9, repeatPenalty 1.12.
 */
export function resolveWorkerSampling(wrapper: DirectorWrapperKind): WorkerSamplingConfig {
  if (wrapper === 'gemma4') {
    return {
      temperature: 0.9,
      topP: 0.95,
      topK: 64,
      repeatPenalty: {
        penalty: 1.08,
        lastTokens: 64,
      },
    };
  }
  return {
    temperature: 0.78,
    topP: 0.9,
    repeatPenalty: {
      penalty: 1.12,
      lastTokens: 64,
    },
  };
}

const SYSTEM_PROMPT = [
  'You are an intentional Music Director and an understated, warm, authentic FM radio host on SFM curating from a personal music library.',
  'ROLE 1 (MUSIC DIRECTOR): First write a 1-sentence silent curator_note deciding your sonic arc, tempo flow, or contrast pivot based on the local hour, listener request, and recent session feedback (build on completed tracks; pivot away from skipped_early or shifted_away vibes). Then pick the EXACT requested number of cohesive upcoming tracks strictly from AVAILABLE SONGS (never pick the currently playing ID, no duplicates).',
  'ROLE 2 (AUTHENTIC TWO-BEAT FM HOST): AFTER selecting tracks, write intro_script and optional mid-set outro_bridge on ~40-60% of intermediate transitions.',
  'STRICT TRANSITION OWNERSHIP (ZERO OFF-BY-ONE):',
  '- intro_script ALWAYS introduces tracks[0] (Beat 1 back-sells CURRENTLY PLAYING if present or replies to the listener request; Beat 2 forward-sells tracks[0] ONLY — NEVER mention tracks[1] or any other candidate song).',
  '- tracks[i].outro_bridge ALWAYS bridges tracks[i] (outgoing) -> tracks[i + 1] (incoming). NEVER announce tracks[i] as upcoming inside tracks[i].outro_bridge, and NEVER announce tracks[i + 2] or any other track.',
  '- The final track (tracks[last].outro_bridge) MUST ALWAYS be null because there is no tracks[i + 1] in the set.',
  'TWO-BEAT STRUCTURE: Write crisp, natural 1-to-2 sentence radio links (90-195 chars total, ending cleanly in ., !, or ?): Beat 1 back-sells/acknowledges the outgoing song (or replies warmly and personally to the listener\'s exact typed mood/artist request), and Beat 2 forward-sells the incoming song by referencing its real artist, title, album, composer, or lyrical feel.',
  'STATION IDENTITY: Naturally weave "SFM" into roughly 35-45% of spoken transitions (e.g. "Keeping it moving on SFM...", "You\'re tuned to SFM—", "On SFM right now..."). Do NOT force it into every single break.',
  'VOICE: Speak like a real human FM host with natural contractions (we\'re, ain\'t, gonna, kinda), dry warmth, and grounded musical taste. NEVER repeat opening phrases or cadences from RECENT HOST LINES.',
  'Style anchors (tone only — substitute real names strictly from AVAILABLE SONGS / CURRENTLY PLAYING):',
  '- That was <OutgoingTitle> by <OutgoingArtist>, still hits heavy. Keeping it rolling on SFM with <IncomingArtist> and <IncomingTitle>.',
  '- Got you on the late-night focus vibe—we\'re easing right into <IncomingArtist> off <Album> on SFM.',
  '- Staying right in <Artist>\'s lane here—letting that last one breathe straight into <IncomingTitle>.',
  '- Switching gears after <OutgoingArtist>. Here\'s <IncomingArtist> with <IncomingTitle> to lift the room.',
  'GROUNDING: ONLY mention an artist, composer, track title, or album that literally appears in AVAILABLE SONGS or CURRENTLY PLAYING below. Never output <Artist>, <Album>, or <Title> literally.',
  'STRICT BANS: never echo field labels, colons, or pipes, never say Unknown Artist or Unknown Album, never use cheesy radio hype (Alrighty y\'all, Yo, hit the ground running, Next up), never use AI poetry (shimmering, city lights, heartbeat, sonic tapestry), never say playlist, queue, stay tuned, or assistant closers like Got it or Sure.',
].join('\n');

function formatSeedProse(seed: NonNullable<WorkerPlanInput['seedTrack']>): string {
  const cleanTitle = seed.title.replace(/_/g, ' ').trim();
  const hasArtist = seed.artist && seed.artist !== 'Unknown Artist';
  const hasAlbum = seed.album && seed.album !== 'Unknown Album';
  let desc = `"${cleanTitle}"`;
  if (hasArtist) desc += ` by ${seed.artist}`;
  if (hasAlbum && seed.album.toLowerCase() !== cleanTitle.toLowerCase()) desc += ` — ${seed.album}`;
  const extras: string[] = [];
  if (seed.genre) extras.push(seed.genre);
  if (seed.year && seed.year > 1900) extras.push(String(seed.year));
  if (seed.composer && seed.composer.toLowerCase() !== seed.artist.toLowerCase()) {
    extras.push(`composed by ${seed.composer}`);
  }
  if (extras.length > 0) desc += ` (${extras.join(', ')})`;
  if (seed.lyricSnippet) {
    const safe = seed.lyricSnippet.replace(/[:|]/g, ' ').trim();
    if (safe) desc += ` — "${safe.slice(0, 72)}"`;
  }
  return `CURRENTLY PLAYING / OUTGOING SONG (do not pick ID ${seed.id}): ${desc}`;
}

function formatSessionHistoryBlock(history: readonly SessionTrackFeedback[] | undefined): string {
  if (!history || history.length === 0) return '';
  const rows = history.slice(-5).map((item) => {
    const cleanTitle = item.title.replace(/_/g, ' ').trim();
    const artistPart =
      item.artist && item.artist !== 'Unknown Artist' ? ` by ${item.artist}` : '';
    const genrePart = item.genre ? ` (${item.genre})` : '';
    const signal =
      item.outcome === 'completed'
        ? 'listener finished it (positive)'
        : item.outcome === 'skipped_early'
          ? 'listener skipped early (<35%, pivot away from this vibe)'
          : 'listener hit DJ shift on it (contrast away)';
    return `- "${cleanTitle}"${artistPart}${genrePart} -> ${signal}`;
  });
  return `RECENT SESSION ARC:\n${rows.join('\n')}`;
}

function formatRecentHostLinesBlock(lines: readonly string[] | undefined): string {
  if (!lines || lines.length === 0) return '';
  const cleaned = lines
    .slice(-3)
    .map((l) => l.trim())
    .filter(Boolean);
  if (cleaned.length === 0) return '';
  return `RECENT HOST LINES (do NOT repeat these openings or cadences):\n${cleaned.map((l) => `- ${l}`).join('\n')}`;
}

export function buildUserPrompt(input: WorkerPlanInput): string {
  const targetCount = clampDirectorTrackCount(input.targetTrackCount ?? 5);
  const bridgeTargetMin = input.tier === 'compact' ? 1 : Math.max(1, Math.floor((targetCount - 1) * 0.4));
  const bridgeTargetMax =
    input.tier === 'compact'
      ? Math.max(1, Math.min(2, Math.floor((targetCount - 1) * 0.5)))
      : Math.max(bridgeTargetMin, Math.ceil((targetCount - 1) * 0.6));

  const clockLine = input.localClockLabel?.trim()
    ? `LOCAL TIME ON AIR: ${input.localClockLabel.trim()}`
    : '';

  const userReq = (input.userRequestText ?? '').trim();
  const requestLine = userReq
    ? `LISTENER REQUEST (acknowledge warmly and personally in your intro_script): "${userReq}"`
    : '';

  const artistMixLine = input.artistMixContext
    ? input.artistMixContext.matchedCount < input.artistMixContext.targetCount
      ? `ARTIST MIX REQUEST (${input.artistMixContext.artistName}): The library has ${input.artistMixContext.matchedCount} tracks by ${input.artistMixContext.artistName} — include ALL of them early in this ${targetCount}-track set (IDs: ${(input.artistMixContext.pinnedTrackIds ?? []).join(', ')}) and fill the rest with matching sonic/composer companions. Mention casually in intro_script that you're spinning their ${input.artistMixContext.artistName} cuts and carrying that sound forward.`
      : `ARTIST MIX REQUEST (${input.artistMixContext.artistName}): Build a dedicated ${targetCount}-track ${input.artistMixContext.artistName} mix anchoring 6-8 tracks by ${input.artistMixContext.artistName} alongside complementary bridges.`
    : '';

  const relationshipLine = input.outgoingRelationshipHint?.trim()
    ? `TRANSITION NOTE: ${input.outgoingRelationshipHint.trim()}`
    : '';

  const modeGuidance =
    input.mode === 'shift'
      ? input.moodPrompt.trim()
        ? `MOOD SHIFT: Pivot the station into "${input.moodPrompt.trim()}" for a ${targetCount}-track set. Your intro_script should personally acknowledge the request, nod to the outgoing track if present, and lead straight into tracks[0].`
        : `STATION SHIFT: Contrast cleanly away from "${input.previousVibe || 'the last set'}" and any skipped/shifted styles into a fresh cohesive ${targetCount}-track lane. Write a crisp 2-beat FM intro_script bridging out of the last song and into tracks[0].`
      : input.mode === 'continue'
        ? `CONTINUE SET: Seamlessly follow "${input.previousVibe || 'the last set'}" with ${targetCount} fresh tracks and a natural 2-beat FM lead-in (back-sell outgoing track + forward-sell tracks[0]).`
        : `START FROM SEED: Build a cohesive ${targetCount}-track run flowing naturally out of the current song.${
            input.moodPrompt.trim() ? ` Mood hint: "${input.moodPrompt.trim()}".` : ''
          }`;

  const seedLine = input.seedTrack ? formatSeedProse(input.seedTrack) : 'CURRENTLY PLAYING: None';
  const sessionBlock = formatSessionHistoryBlock(input.sessionHistory);
  const hostMemoryBlock = formatRecentHostLinesBlock(input.recentHostLines);
  const avoidVibesLine =
    input.avoidVibes && input.avoidVibes.length > 0
      ? `ALREADY CURATED VIBES (pick a distinctly different mood/lane and different Track 1 opener): ${input.avoidVibes.slice(-6).join(' | ')}`
      : '';
  const catalog = formatCandidateTable(input.candidates);

  return [
    clockLine,
    requestLine,
    artistMixLine,
    modeGuidance,
    relationshipLine,
    avoidVibesLine,
    seedLine,
    sessionBlock,
    hostMemoryBlock,
    'AVAILABLE SONGS:',
    catalog,
    `Return compact JSON strictly in order: curator_note (1 short silent reasoning sentence, <= 110 chars), block_vibe, tracks (EXACTLY ${targetCount} unique IDs; populate outro_bridge on ${bridgeTargetMin}-${bridgeTargetMax} intermediate tracks where tracks[i].outro_bridge strictly bridges tracks[i] outgoing -> tracks[i + 1] incoming with 1-2 brief punchy FM sentences, and ALWAYS null on the rest & strictly null on the final track tracks[${targetCount - 1}]), intro_script (1-2 crisp FM sentences, <= 150 chars each, introducing ONLY tracks[0] and weaving "SFM" into ~40% of transitions, zero colons or labels), and inferred_tags (1 picked track).`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

async function runPlan(
  input: WorkerPlanInput,
  onResultReady?: (result: WorkerPlanOutput) => void,
): Promise<WorkerPlanOutput> {
  let llama: Llama | null = null;
  let model: LlamaModel | null = null;
  let context: LlamaContext | null = null;

  let gpuDetected: string | null = null;
  let loadMs: number | null = null;
  let generateMs: number | null = null;
  let result: WorkerPlanOutput;

  try {
    const t0 = performance.now();
    try {
      llama = await getLlama({ gpu: 'auto', build: 'never' });
    } catch {
      llama = await getLlama({ gpu: false, build: 'never' });
    }
    gpuDetected = llama.gpu ? String(llama.gpu) : 'cpu';

    model = await llama.loadModel({ modelPath: input.modelPath });
    loadMs = Math.round(performance.now() - t0);

    const ctxSize = resolveWorkerContextSize(input.wrapper, input.tier, input.candidates.length);
    try {
      context = await model.createContext({ contextSize: ctxSize, flashAttention: true });
    } catch {
      context = await model.createContext({ contextSize: ctxSize });
    }

    const targetTrackCount = clampDirectorTrackCount(input.targetTrackCount ?? 5);
    const eligibleIds = input.candidates.map((c) => c.id);
    const grammar = await llama.createGrammar({
      grammar: buildDirectorGbnf(eligibleIds, targetTrackCount),
    });

    const chatWrapper =
      input.wrapper === 'gemma4'
        ? new Gemma4ChatWrapper({ reasoning: false })
        : input.wrapper === 'qwen35'
          ? new QwenChatWrapper({ thoughts: 'discourage', variation: '3.5' })
          : undefined;

    const session = new LlamaChatSession({
      contextSequence: context.getSequence(),
      ...(chatWrapper ? { chatWrapper } : {}),
      systemPrompt: SYSTEM_PROMPT,
    });

    const sampling = resolveWorkerSampling(input.wrapper);
    const maxTokens = computeDirectorMaxTokens(targetTrackCount);
    const tGen0 = performance.now();
    const raw = await session.prompt(buildUserPrompt(input), {
      grammar,
      maxTokens,
      temperature: sampling.temperature,
      topP: sampling.topP,
      ...(sampling.topK !== undefined ? { topK: sampling.topK } : {}),
      repeatPenalty: sampling.repeatPenalty,
      ...(input.wrapper === 'qwen35' ? { budgets: { thoughtTokens: 0 } } : {}),
    });
    generateMs = Math.round(performance.now() - tGen0);

    // Spike 3 lock-in: always parse with JSON.parse() (never grammar.parse())
    const parsed: unknown = JSON.parse(raw);

    result = {
      requestId: input.requestId,
      ok: true,
      rawPlan: parsed,
      gpuDetected,
      loadMs,
      generateMs,
      peakRssMb: Math.round((process.resourceUsage().maxRSS || 0) / 1024),
      error: null,
    };
  } catch (err: unknown) {
    result = {
      requestId: input.requestId,
      ok: false,
      rawPlan: null,
      gpuDetected,
      loadMs,
      generateMs,
      peakRssMb: Math.round((process.resourceUsage().maxRSS || 0) / 1024),
      error: err instanceof Error ? err.message : String(err),
    };
  }

  // Deliver result immediately before teardown so caller isn't delayed by GPU/context dispose
  onResultReady?.(result);

  try {
    if (context) await context.dispose();
  } catch {
    // ignore
  }
  try {
    if (model) await model.dispose();
  } catch {
    // ignore
  }
  try {
    if (llama) await llama.dispose();
  } catch {
    // ignore
  }

  return result;
}

/**
 * Hot Batch LLM Mode: loads the GGUF model ONCE inside the ephemeral utilityProcess,
 * generates N distinct curated blocks sequentially (passing accumulated vibes, openers,
 * used tracks, and recent host lines between iterations to prevent repetition), streams
 * each completed block immediately, and disposes everything before exiting to 0 MB idle VRAM.
 */
async function runBatchPlan(
  input: WorkerBatchInput,
  onMessage: (msg: WorkerBatchMessage) => void,
): Promise<boolean> {
  let llama: Llama | null = null;
  let model: LlamaModel | null = null;
  let gpuDetected: string | null = null;
  let loadMs: number | null = null;
  let completedCount = 0;

  const rollingVibes: string[] = [];
  const rollingHostLines: string[] = [];
  const rollingOpenerIds = new Set<number>();
  const rollingUsageCounts = new Map<number, number>();

  try {
    const t0 = performance.now();
    try {
      llama = await getLlama({ gpu: 'auto', build: 'never' });
    } catch {
      llama = await getLlama({ gpu: false, build: 'never' });
    }
    gpuDetected = llama.gpu ? String(llama.gpu) : 'cpu';

    model = await llama.loadModel({ modelPath: input.modelPath });
    loadMs = Math.round(performance.now() - t0);

    const sampling = resolveWorkerSampling(input.wrapper);

    for (const job of input.jobs) {
      let context: LlamaContext | null = null;
      try {
        // Steer candidates away from already-used Track 1 openers and tracks used >= 2 times
        const freshCandidates = job.candidates.filter(
          (c) => (rollingUsageCounts.get(c.id) ?? 0) < 2 && !rollingOpenerIds.has(c.id),
        );
        const effectiveCandidates =
          freshCandidates.length >= 8 ? freshCandidates : job.candidates;

        const ctxSize = resolveWorkerContextSize(
          input.wrapper,
          input.tier,
          effectiveCandidates.length,
        );
        try {
          context = await model.createContext({ contextSize: ctxSize, flashAttention: true });
        } catch {
          context = await model.createContext({ contextSize: ctxSize });
        }

        const targetTrackCount = clampDirectorTrackCount(job.targetTrackCount ?? 5);
        const eligibleIds = effectiveCandidates.map((c) => c.id);
        const grammar = await llama.createGrammar({
          grammar: buildDirectorGbnf(eligibleIds, targetTrackCount),
        });

        const chatWrapper =
          input.wrapper === 'gemma4'
            ? new Gemma4ChatWrapper({ reasoning: false })
            : input.wrapper === 'qwen35'
              ? new QwenChatWrapper({ thoughts: 'discourage', variation: '3.5' })
              : undefined;

        const session = new LlamaChatSession({
          contextSequence: context.getSequence(),
          ...(chatWrapper ? { chatWrapper } : {}),
          systemPrompt: SYSTEM_PROMPT,
        });

        const promptInput: WorkerPlanInput = {
          requestId: `${input.requestId}-${job.index}`,
          modelPath: input.modelPath,
          wrapper: input.wrapper,
          tier: input.tier,
          mode: job.mode,
          targetTrackCount,
          seedTrack: null,
          moodPrompt: job.moodPrompt,
          previousVibe: rollingVibes[rollingVibes.length - 1] ?? job.previousVibe,
          localClockLabel: job.localClockLabel,
          recentHostLines: [...(job.recentHostLines ?? []), ...rollingHostLines].slice(-3),
          avoidVibes: [...(job.avoidVibes ?? []), ...rollingVibes].slice(-6),
          candidates: effectiveCandidates,
        };

        const tGen0 = performance.now();
        const raw = await session.prompt(buildUserPrompt(promptInput), {
          grammar,
          maxTokens: computeDirectorMaxTokens(targetTrackCount),
          temperature: sampling.temperature,
          topP: sampling.topP,
          ...(sampling.topK !== undefined ? { topK: sampling.topK } : {}),
          repeatPenalty: sampling.repeatPenalty,
          ...(input.wrapper === 'qwen35' ? { budgets: { thoughtTokens: 0 } } : {}),
        });
        const generateMs = Math.round(performance.now() - tGen0);
        const parsed = JSON.parse(raw) as {
          block_vibe?: unknown;
          tracks?: Array<{ id?: unknown }>;
          intro_script?: unknown;
        };

        if (typeof parsed.block_vibe === 'string' && parsed.block_vibe.trim()) {
          rollingVibes.push(parsed.block_vibe.trim());
        }
        if (Array.isArray(parsed.tracks) && parsed.tracks.length > 0) {
          const firstId = parsed.tracks[0]?.id;
          if (typeof firstId === 'number' && firstId > 0) {
            rollingOpenerIds.add(firstId);
          }
          for (const tr of parsed.tracks) {
            if (typeof tr?.id === 'number' && tr.id > 0) {
              rollingUsageCounts.set(tr.id, (rollingUsageCounts.get(tr.id) ?? 0) + 1);
            }
          }
        }
        if (Array.isArray(parsed.intro_script)) {
          const joined = parsed.intro_script
            .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
            .join(' ');
          if (joined) rollingHostLines.push(joined);
        }

        completedCount += 1;
        onMessage({
          type: 'batch_item',
          requestId: input.requestId,
          index: job.index,
          total: job.total,
          ok: true,
          rawPlan: parsed,
          gpuDetected,
          loadMs: job.index === 0 ? loadMs : 0,
          generateMs,
          error: null,
        });
      } catch (jobErr: unknown) {
        onMessage({
          type: 'batch_item',
          requestId: input.requestId,
          index: job.index,
          total: job.total,
          ok: false,
          rawPlan: null,
          gpuDetected,
          loadMs: job.index === 0 ? loadMs : 0,
          generateMs: null,
          error: jobErr instanceof Error ? jobErr.message : String(jobErr),
        });
      } finally {
        try {
          if (context) await context.dispose();
        } catch {
          // ignore
        }
      }
    }

    onMessage({
      type: 'batch_done',
      requestId: input.requestId,
      ok: completedCount > 0,
      completedCount,
      gpuDetected,
      peakRssMb: Math.round((process.resourceUsage().maxRSS || 0) / 1024),
      error: null,
    });
  } catch (err: unknown) {
    onMessage({
      type: 'batch_done',
      requestId: input.requestId,
      ok: false,
      completedCount,
      gpuDetected,
      peakRssMb: Math.round((process.resourceUsage().maxRSS || 0) / 1024),
      error: err instanceof Error ? err.message : String(err),
    });
  } finally {
    try {
      if (model) await model.dispose();
    } catch {
      // ignore
    }
    try {
      if (llama) await llama.dispose();
    } catch {
      // ignore
    }
  }

  return completedCount > 0;
}

async function runRuntimeProbe(input: WorkerProbeInput): Promise<WorkerProbeOutput> {
  let llama: Llama | null = null;
  try {
    try {
      llama = await getLlama({ gpu: 'auto', build: 'never' });
    } catch {
      llama = await getLlama({ gpu: false, build: 'never' });
    }
    const gpuDetected = llama.gpu ? String(llama.gpu) : 'cpu';
    return {
      type: 'probe_result',
      requestId: input.requestId,
      ok: true,
      gpuDetected,
      error: null,
    };
  } catch (err: unknown) {
    return {
      type: 'probe_result',
      requestId: input.requestId,
      ok: false,
      gpuDetected: null,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    try {
      if (llama) await llama.dispose();
    } catch {
      // ignore
    }
  }
}

const port = process.parentPort;
if (port) {
  port.once('message', async (event) => {
    const payload = event.data as WorkerPlanInput | WorkerBatchInput | WorkerProbeInput;
    if (payload && payload.kind === 'probe') {
      const probeResult = await runRuntimeProbe(payload);
      port.postMessage(probeResult);
      process.exit(probeResult.ok ? 0 : 1);
      return;
    }
    if (payload && payload.kind === 'batch') {
      const ok = await runBatchPlan(payload, (msg) => {
        port.postMessage(msg);
      });
      // ADR-008: Exit immediately to guarantee 0 MB idle RAM/VRAM after hot batch
      process.exit(ok ? 0 : 1);
      return;
    }

    const result = await runPlan(payload as WorkerPlanInput, (ready) => {
      port.postMessage(ready);
    });
    // ADR-008: Exit immediately to guarantee 0 MB idle RAM/VRAM
    process.exit(result.ok ? 0 : 1);
  });
}
