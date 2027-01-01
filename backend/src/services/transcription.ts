import { safeFetch, AUDIO_REDIRECT_HOPS } from './url-guard.js';
import fs from 'fs/promises';
import { createWriteStream } from 'fs';
import { pipeline } from 'stream/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import ffmpeg from 'fluent-ffmpeg';
import { getAudioDuration } from './audio-utils.js';
import { getTranscriptionClientForUser, type TranscriptionConfig } from './ai-providers.js';
import { PROCESSING_CONFIG } from '../config/processing.js';
import { getTempDir } from '../config/storage.js';
import { cachePodcastAudio, evictCachedPodcastAudio, getCachedPodcastAudioSize, makeRoomOnVolume } from './podcast-cache.js';
import { measureLoudness, saveLoudness, QUIET_BELOW } from './loudness.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function compressAudio(inputPath: string, outputPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    ffmpeg(inputPath)
      .audioChannels(1)
      .audioBitrate('64k')
      .audioFrequency(16000)
      .format('mp3')
      .on('end', () => resolve())
      .on('error', reject)
      .save(outputPath);
  });
}

// Each chunk goes into `tempFiles` before it is written, so a split that fails halfway (a full
// volume) still has its chunks deleted.
async function splitAudioIntoChunks(inputPath: string, chunkDurationSeconds: number, tempFiles: string[], bitrate = '64k'): Promise<string[]> {
  const duration = await getAudioDuration(inputPath);
  const numChunks = Math.ceil(duration / chunkDurationSeconds);
  const chunkFiles: string[] = [];
  
  for (let i = 0; i < numChunks; i++) {
    const startTime = i * chunkDurationSeconds;
    const chunkPath = inputPath.replace('.mp3', `_chunk_${i}.mp3`);
    tempFiles.push(chunkPath);
    await new Promise<void>((resolve, reject) => {
      ffmpeg(inputPath)
        .setStartTime(startTime)
        .setDuration(chunkDurationSeconds)
        .audioChannels(1)
        .audioBitrate(bitrate)
        .audioFrequency(16000)
        .format('mp3')
        .on('end', () => resolve())
        .on('error', reject)
        .save(chunkPath);
    });
    chunkFiles.push(chunkPath);
  }
  return chunkFiles;
}

// Retry a chunk API call on transient errors: network drops (ECONNRESET, socket hang up,
// etc., backoff 2s/4s/8s) AND provider capacity blips (HTTP 429 "Model busy, retry later" /
// 5xx, backoff 15s/30s/60s, a busy model needs breathing room rather than a quick hammer).
// Throws immediately on anything else (e.g. auth failures). Seen live 2026-07-27: DeepInfra
// answered 429 Model busy on whisper-large-v3 and the old network-only classification gave
// up after one attempt. Seen live 2026-09-03: undici's "TypeError: fetch failed" (cause
// HeadersTimeoutError, code UND_ERR_HEADERS_TIMEOUT, DeepInfra never answered) also gave up
// after one attempt, so undici error codes and "fetch failed"/timeout messages now count as
// network errors too.
async function withChunkRetry<T>(fn: () => Promise<T>, chunkLabel: string, maxRetries = 3): Promise<T> {
  for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
    try {
      return await fn();
    } catch (error: any) {
      const isNetworkError =
        error?.code === 'ECONNRESET' ||
        error?.cause?.code === 'ECONNRESET' ||
        (typeof error?.cause?.code === 'string' && error.cause.code.startsWith('UND_ERR')) ||
        error?.cause?.type === 'system' ||
        error?.constructor?.name === 'APIConnectionError' ||
        (typeof error?.message === 'string' &&
          /connection|socket hang up|network|fetch failed|timeout|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN/i.test(error.message));

      // The DeepInfra native path throws "DeepInfra transcription HTTP <status> ..." messages,
      // and a status property is checked too.
      const status = error?.status ?? error?.response?.status;
      const isCapacityError =
        status === 429 ||
        (typeof status === 'number' && status >= 500) ||
        (typeof error?.message === 'string' && /HTTP (429|5\d\d)/.test(error.message));

      if ((!isNetworkError && !isCapacityError) || attempt > maxRetries) {
        // The generic undici message hides the real reason, so name the cause when there is one.
        const cause = error?.cause?.code || error?.cause?.message || '';
        console.error(`${chunkLabel} failed after ${attempt} attempt(s), giving up.${cause ? ` (cause: ${cause})` : ''}`);
        throw error;
      }

      const delayMs = isCapacityError
        ? [15000, 30000, 60000][Math.min(attempt - 1, 2)]
        : Math.pow(2, attempt) * 1000; // 2s, 4s, 8s
      console.log(`${chunkLabel} ${isCapacityError ? 'capacity' : 'network'} error (${error?.cause?.code || error?.message}), retrying in ${delayMs / 1000}s (attempt ${attempt}/${maxRetries})...`);
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
  }
  // TypeScript requires this but the loop always returns or throws
  throw new Error('Unreachable');
}

// One word of a transcript, as stored in transcript_words. `speaker` (0, 1, ...) is set only by a
// model that labels speakers (Nemotron). `part` marks the first word of every part after the
// first when a long episode is transcribed in parts: the speaker numbers of a part are its own.
export type TranscriptWord = { word: string; start: number; end: number; speaker?: number; part?: number };

// Normalized per-file transcription result (word shape matches what read-along/DB expect).
type ChunkResult = { text: string; words: TranscriptWord[] };

// DeepInfra's speaker label, "speaker_0", as the number 0. Anything else counts as no label.
function speakerNumber(label: unknown): number | undefined {
  if (typeof label === 'number' && Number.isInteger(label)) return label;
  const m = typeof label === 'string' ? label.match(/(\d+)$/) : null;
  return m ? Number(m[1]) : undefined;
}

// Params for DeepInfra's NATIVE Whisper endpoint (v1).
//
// REALITY CHECK (schema-verified 2026-07-26 via GET api.deepinfra.com/models/<model>):
// the endpoint's documented input fields are ONLY: service_tier, audio, task, initial_prompt,
// temperature, language, chunk_level, chunk_length_s, webhook. That means several fields below
// (word_timestamps, condition_on_previous_text, and the three thresholds) are NOT in the schema
// and are presumably ignored. They are kept for now because the repetition loops ("even. even.
// even.") demonstrably stopped after the native-endpoint switch and removing anything from a
// working recipe deserves its own test (the real fix was likely the endpoint's different
// inference pipeline plus chunk_level=word, not these params). A `vad` param does NOT exist
// (a staged vad experiment on 2026-07-26 was a no-op and was removed the same day).
// chunk_length_s (1-30, default 30) is the one REAL spare knob if window-boundary word drops
// ever need attacking on the cheap.
const DEEPINFRA_WHISPER_PARAMS: Record<string, string> = {
  // Read-along needs per-word timestamps: chunk_level=word is the switch that makes the native
  // endpoint emit word-level output (the default chunk_level=segment returns text only, which
  // broke read-along). The response can put words at the top level OR nested inside
  // segments[].words, so extractDeepInfraWords() below reads both.
  chunk_level: 'word',
  word_timestamps: 'true',
  condition_on_previous_text: 'false',
  temperature: '0',
  compression_ratio_threshold: '2.4',
  logprob_threshold: '-1',
  no_speech_threshold: '0.6',
};

// Pull per-word timestamps out of a DeepInfra native response, wherever they live:
// (1) a top-level `words` array, or (2) nested under each `segments[].words`. Word objects may use
// `word` or `text` for the token. Returns [] if the response carries no real per-word timing.
export function extractDeepInfraWords(json: any): ChunkResult['words'] {
  const norm = (w: any): TranscriptWord => {
    const word: TranscriptWord = { word: w.word ?? w.text ?? '', start: Number(w.start), end: Number(w.end) };
    const speaker = speakerNumber(w.speaker);
    if (speaker !== undefined) word.speaker = speaker;
    return word;
  };
  const valid = (w: { start: number; end: number }) => Number.isFinite(w.start) && Number.isFinite(w.end);

  if (Array.isArray(json?.words) && json.words.length > 0) {
    return json.words.map(norm).filter(valid);
  }
  if (Array.isArray(json?.segments)) {
    const nested: any[] = [];
    for (const seg of json.segments) {
      if (Array.isArray(seg?.words) && seg.words.length > 0) nested.push(...seg.words);
    }
    if (nested.length > 0) return nested.map(norm).filter(valid);
  }
  return [];
}

// Fallback: if the native response ever lacks per-word timestamps, spread each segment's words
// evenly across the segment's [start, end] span so read-along still works (approximately) instead
// of breaking entirely. This is timing interpolation WITHIN a known segment, not content-transcript
// matching, so it does not violate the "no fuzzy alignment" rule.
function wordsFromSegments(segments: any[]): ChunkResult['words'] {
  const out: ChunkResult['words'] = [];
  for (const seg of segments) {
    const segStart = Number(seg.start) || 0;
    const segEnd = Number(seg.end);
    const end = Number.isFinite(segEnd) ? segEnd : segStart;
    const tokens = String(seg.text ?? '').trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) continue;
    const per = Math.max(end - segStart, 0) / tokens.length;
    const speaker = speakerNumber(seg.speaker);
    tokens.forEach((tok, idx) => {
      const word: TranscriptWord = { word: tok, start: segStart + per * idx, end: segStart + per * (idx + 1) };
      if (speaker !== undefined) word.speaker = speaker;
      out.push(word);
    });
  }
  return out;
}

// NVIDIA's Nemotron 3.5 Transcribe on DeepInfra takes the same native endpoint and answers in
// the same shape (words with word/start/end), and ignores the Whisper-only params above
// (tested 2026-12-10). Three differences:
//   - "It handles recordings up to one hour" (its DeepInfra model page), so longer audio is
//     split (NEMOTRON_PART_SECONDS).
//   - "On multi-speaker audio, word timestamps need <spk:N> speaker tags in the instruction or
//     diarize", so diarize is on. Each word then carries a speaker label "that stays the same
//     across the whole recording", which is one request. The Transcript tab shows the labels.
//   - Speaker labels hold only within one request, so a large file is not cut into the
//     15-minute chunks Whisper gets: it goes as few parts of at most 55 minutes, at 48 kbps
//     (about 20 MB for 55 minutes, under the 25 MB that DeepInfra takes). A 75-second test
//     clip at 48 kbps gave the same speaker turns as at 64 kbps (2026-12-17).
// By default it writes "a readable transcript without fillers": no "um" or repeated words.
function isNemotron(model: string): boolean {
  return /nemotron/i.test(model);
}

const NEMOTRON_PART_SECONDS = 55 * 60;

// Call DeepInfra's native inference endpoint (NOT the OpenAI-compatible one) so the safety params
// above are actually honored. Native response returns words as { start, end, text }; we remap
// `text` -> `word` so the rest of the pipeline is unchanged.
async function transcribeFileDeepInfra(filePath: string, apiKey: string, model: string, language?: string): Promise<ChunkResult> {
  const fileBuffer = await fs.readFile(filePath);
  const form = new FormData();
  form.append('audio', new Blob([fileBuffer], { type: 'audio/mpeg' }), 'audio.mp3');
  for (const [key, value] of Object.entries(DEEPINFRA_WHISPER_PARAMS)) form.append(key, value);
  if (language) form.append('language', language);
  if (isNemotron(model)) form.append('diarize', 'true');

  const url = `https://api.deepinfra.com/v1/inference/${model}`;
  const res = await globalThis.fetch(url, {
    method: 'POST',
    headers: { Authorization: `bearer ${apiKey}` },
    body: form,
  });

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`DeepInfra transcription HTTP ${res.status} ${res.statusText}: ${body.slice(0, 300)}`);
  }

  const json: any = await res.json();
  let words = extractDeepInfraWords(json);

  if (words.length === 0) {
    const segments: any[] = Array.isArray(json.segments) ? json.segments : [];
    // Diagnostic: log the ACTUAL response shape so we can see exactly where (if anywhere) the
    // per-word data is, instead of guessing. This fires only when real words weren't found.
    const seg0 = segments[0];
    console.warn(
      `[Transcription] No per-word timestamps found. shape: ` +
      `topWords=${Array.isArray(json.words) ? json.words.length : 'none'}, ` +
      `segments=${segments.length}, ` +
      `seg0keys=${seg0 ? Object.keys(seg0).join('|') : '-'}, ` +
      `seg0words=${Array.isArray(seg0?.words) ? seg0.words.length : 'none'}`
    );
    if (segments.length > 0) {
      // Last-resort: interpolate word timings from segment spans so read-along is at least roughly synced.
      console.warn('[Transcription] Synthesizing word timings from segments (read-along timing approximate).');
      words = wordsFromSegments(segments);
    } else {
      console.warn('[Transcription] WARNING: DeepInfra native endpoint returned neither words nor segments.');
    }
  }
  return { text: json.text ?? '', words };
}

// Transcribe a single audio file. No prompt is sent: condition_on_previous_text=false handles
// continuity, and feeding the previous chunk's tail as a prompt is exactly what seeds
// cross-chunk loops.
async function transcribeFile(filePath: string, config: TranscriptionConfig, label: string, language?: string): Promise<ChunkResult> {
  return withChunkRetry(() => transcribeFileDeepInfra(filePath, config.apiKey, config.model, language), label);
}

// At most this many downloaded episodes are transcribed at once. Each one holds the whole
// episode on the volume, plus its chunks and its cache copy, about 2.5 times the file (150 to
// 250 MB for a 1 to 2 hour episode). On 2026-10-23 a bulk Summarize started 13 at once, the
// 5 GB volume filled up, and one transcript and two cache copies failed. The others wait
// their turn, and their items go on showing that the transcript is being made.
const MAX_PARALLEL_DOWNLOADS = 3;
// Free space a download should find on the volume, twice what a 2-hour episode uses (its
// download, chunks and cache copy, about 300 MB). Cached episodes make way for it.
const FREE_SPACE_FOR_DOWNLOAD = 600 * 1024 * 1024;
let downloadsRunning = 0;
const downloadsWaiting: Array<() => void> = [];

async function takeDownloadSlot(): Promise<void> {
  if (downloadsRunning < MAX_PARALLEL_DOWNLOADS) {
    downloadsRunning++;
    return;
  }
  console.log(`[Transcription] ${downloadsRunning} episodes are being transcribed, this one waits its turn (${downloadsWaiting.length} already waiting)`);
  await new Promise<void>((resolve) => downloadsWaiting.push(resolve));
}

function releaseDownloadSlot(): void {
  const next = downloadsWaiting.shift();
  // The slot goes straight to the next waiting episode, so the count stays the same
  if (next) next();
  else downloadsRunning--;
}

/** Downloads an episode to `dest`. Downloads fail transiently in the wild (2026-07-07: a 163 MB
 *  episode failed once with a bare "fetch failed" and worked on retry), so it tries up to 3
 *  times with a short backoff. A 4xx answer is permanent (a dead URL does not heal). */
async function downloadEpisode(url: string, dest: string): Promise<void> {
  // Log without the query string: article URLs carry the audio access token.
  console.log(`[Transcription] Downloading audio from ${url.split('?')[0]}...`);
  const DOWNLOAD_ATTEMPTS = 3;
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await safeFetch(url, {}, AUDIO_REDIRECT_HOPS);
      if (!response.ok) {
        const err: any = new Error(`Failed to download audio: HTTP ${response.status} ${response.statusText}`);
        err.permanentDownload = response.status >= 400 && response.status < 500;
        throw err;
      }
      if (!response.body) throw new Error('No response body');
      await pipeline(response.body, createWriteStream(dest));
      return;
    } catch (error: any) {
      const cause = error?.cause?.code || error?.cause?.message || '';
      const causeNote = cause ? ` (cause: ${cause})` : '';
      if (error?.permanentDownload || attempt >= DOWNLOAD_ATTEMPTS) {
        console.error(`[Transcription] Download failed after ${attempt} attempt(s): ${error.message}${causeNote}`);
        throw error;
      }
      const delayMs = attempt * 10_000; // 10s, then 20s
      console.warn(`[Transcription] Download attempt ${attempt}/${DOWNLOAD_ATTEMPTS} failed: ${error.message}${causeNote}, retrying in ${delayMs / 1000}s...`);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

/**
 * Measures a downloaded episode's loudness, stores it, and keeps the cache copy in step with
 * this very download: a copy when the host is one the cache keeps or the episode is quieter
 * than QUIET_BELOW (services/loudness.ts), and otherwise no copy at all. A copy from an earlier
 * download is replaced or removed, never left: some hosts insert other ads in every download,
 * so a transcript only lines up with the bytes it was made from. Never throws.
 */
async function settlePodcastFile(contentId: number, file: string, cacheHost: boolean): Promise<void> {
  try {
    const loudness = await measureLoudness(file);
    if (loudness) {
      await saveLoudness(contentId, loudness.lufs);
      console.log(`[Loudness] ${contentId}: ${loudness.lufs} LUFS in stereo terms (${loudness.channels} channel${loudness.channels === 1 ? '' : 's'})`);
    } else {
      console.warn(`[Loudness] ${contentId}: could not measure the file`);
    }
    const quiet = !!loudness && loudness.lufs < QUIET_BELOW;
    if (cacheHost || quiet) {
      if (quiet && !cacheHost) console.log(`[Loudness] ${contentId}: quieter than ${QUIET_BELOW}, keeping a raised copy`);
      await cachePodcastAudio(contentId, file);
    } else if ((await getCachedPodcastAudioSize(contentId)) !== null) {
      await evictCachedPodcastAudio(contentId);
    }
  } catch (error) {
    console.error(`[Loudness] ${contentId}: measuring or caching failed:`, error);
  }
}

/**
 * For an episode added without a transcript: downloads the whole file once (sharing the
 * download slots with transcripts), measures its loudness and keeps a raised copy when it is
 * quiet. In the background, never blocks the add, never throws. A transcript made later
 * measures its own download again and keeps the copy in step with it (settlePodcastFile).
 */
export async function measureEpisodeLoudness(contentId: number, audioUrl: string): Promise<void> {
  const tempFiles: string[] = [];
  let holdsDownloadSlot = false;
  try {
    await takeDownloadSlot();
    holdsDownloadSlot = true;
    await makeRoomOnVolume(FREE_SPACE_FOR_DOWNLOAD);
    const tempDir = getTempDir();
    await fs.mkdir(tempDir, { recursive: true });
    const file = path.join(tempDir, `loudness_${contentId}_${Date.now()}.mp3`);
    tempFiles.push(file);
    await downloadEpisode(audioUrl, file);
    await settlePodcastFile(contentId, file, false);
  } catch (error: any) {
    console.error(`[Loudness] ${contentId}: download failed, the episode plays at its own level:`, error?.message || error);
  } finally {
    for (const f of tempFiles) await fs.unlink(f).catch(() => {});
    if (holdsDownloadSlot) releaseDownloadSlot();
  }
}

export async function transcribeWithTimestamps(
  audioSource: string | Buffer,
  userId: number,
  // A podcast episode: its download is measured for loudness and the cache copy kept in step
  // with it (settlePodcastFile). cacheHost: the host is one the cache always keeps
  // (shouldCachePodcastHost), the callers check the stored audio_url.
  podcast?: { id: number; cacheHost: boolean },
  // The language of the audio, when it is known. Without it, large-v3-turbo took a Dutch test
  // audio for English and wrote half of it in English (2027-01-01).
  language?: string
): Promise<{
  text: string;
  words: TranscriptWord[];
}> {
  // Declare outside try so finally can clean up even if transcription fails
  const tempFiles: string[] = [];
  let holdsDownloadSlot = false;

  try {
    const config = await getTranscriptionClientForUser(userId);
    if (!config) throw new Error('Transcripts need a DeepInfra API key. Please add one in Settings.');

    const model = config.model;

    if (!Buffer.isBuffer(audioSource)) {
      await takeDownloadSlot();
      holdsDownloadSlot = true;
      await makeRoomOnVolume(FREE_SPACE_FOR_DOWNLOAD);
    }

    const tempDir = getTempDir();
    await fs.mkdir(tempDir, { recursive: true });

    const audioFilename = `audio_transcribe_${Date.now()}.mp3`;
    const audioPath = path.join(tempDir, audioFilename);
    // Listed before it is written, so a download that fails halfway is deleted too
    tempFiles.push(audioPath);

    if (Buffer.isBuffer(audioSource)) {
      // Audio buffer passed directly, write to temp file (avoids HTTP round-trip)
      console.log(`[Transcription] Writing audio buffer (${(audioSource.length / 1024 / 1024).toFixed(1)} MB) to temp file...`);
      await fs.writeFile(audioPath, audioSource);
    } else {
      // URL passed, download it (used for podcast transcription and article read-along)
      await downloadEpisode(audioSource, audioPath);
    }

    const fileStats = await fs.stat(audioPath);
    const fileSizeMB = fileStats.size / (1024 * 1024);

    // The episode is fully on disk right now: measure it and keep the cache copy in step with
    // these very bytes, the ones Whisper hears. Awaited (adds about a minute for long episodes)
    // because the temp file is deleted in finally. settlePodcastFile never throws.
    if (podcast) {
      await settlePodcastFile(podcast.id, audioPath, podcast.cacheHost);
    }

    let transcriptText = '';
    let allWords: TranscriptWord[] = [];

    // Nemotron: the fewest parts of at most 55 minutes, of equal length, at 48 kbps (see
    // isNemotron). A small file under 55 minutes goes as it is.
    let parts: { seconds: number; bitrate: string; reason: string } | null = null;
    if (isNemotron(model)) {
      const duration = await getAudioDuration(audioPath);
      const count = Math.ceil(duration / NEMOTRON_PART_SECONDS);
      // An unknown duration (0) leaves the file whole: it is sent as it is, or compressed below
      if (duration > 0 && (count > 1 || fileSizeMB > PROCESSING_CONFIG.whisper.compressionThresholdMB)) {
        parts = {
          seconds: Math.ceil(duration / count) + 1,
          bitrate: '48k',
          reason: count > 1
            ? `Audio is longer than ${NEMOTRON_PART_SECONDS / 60} minutes, the most ${model} takes at once, splitting into ${count} parts...`
            : `File is ${fileSizeMB.toFixed(2)} MB, re-encoding it at 48 kbps in one part...`,
        };
      }
    } else if (fileSizeMB > PROCESSING_CONFIG.whisper.maxFileSizeMB) {
      parts = {
        seconds: PROCESSING_CONFIG.whisper.chunkDurationMinutes * 60,
        bitrate: '64k',
        reason: `File exceeds ${PROCESSING_CONFIG.whisper.maxFileSizeMB} MB limit (${fileSizeMB.toFixed(2)} MB), splitting...`,
      };
    }
    if (parts) {
      console.log(parts.reason);
      const chunkFiles = await splitAudioIntoChunks(audioPath, parts.seconds, tempFiles, parts.bitrate);

      let timeOffset = 0;
      for (let i = 0; i < chunkFiles.length; i++) {
        // Get the actual chunk duration instead of assuming parts.seconds:
        // FFmpeg splitting may not produce exactly that length
        // due to MP3 frame alignment at the split boundary.
        const chunkDuration = await getAudioDuration(chunkFiles[i]);
        console.log(`Transcribing chunk ${i + 1}/${chunkFiles.length} (${chunkDuration.toFixed(1)}s) using model ${model}...`);

        const { text, words } = await transcribeFile(chunkFiles[i], config, `Chunk ${i + 1}/${chunkFiles.length}`, language);

        transcriptText += (i > 0 ? ' ' : '') + text;

        const adjustedWords: TranscriptWord[] = words.map((word) => ({
          ...word,
          start: word.start + timeOffset,
          end: word.end + timeOffset,
        }));
        // The speaker numbers of each part are its own, so the first word of a later part says
        // where they start over
        if (i > 0 && adjustedWords.length > 0 && adjustedWords.some((w) => w.speaker !== undefined)) {
          adjustedWords[0].part = i;
        }
        allWords.push(...adjustedWords);
        timeOffset += chunkDuration;
      }
    } else {
      let fileToTranscribe = audioPath;
      if (fileSizeMB > PROCESSING_CONFIG.whisper.compressionThresholdMB) {
        console.log('Compressing large file...');
        const compressedPath = audioPath.replace('.mp3', '_compressed.mp3');
        tempFiles.push(compressedPath);
        await compressAudio(audioPath, compressedPath);
        fileToTranscribe = compressedPath;
      }

      console.log(`Transcribing file using model ${model}...`);
      const { text, words } = await transcribeFile(fileToTranscribe, config, 'Single file', language);

      transcriptText = text;
      allWords = words;
    }

    // Whisper can answer silence with only spaces. Stored as an empty value instead, so a
    // non-empty transcript always holds text (the has_transcript flag of GET /api/content/index
    // relies on that, see exportHasTranscript in shared/markdown.ts).
    return { text: transcriptText.trim() ? transcriptText : '', words: allWords };
  } catch (error) {
    console.error('Error transcribing:', error);
    throw error;
  } finally {
    // Cleanup temp files regardless of success or failure
    for (const f of tempFiles) await fs.unlink(f).catch(() => {});
    if (holdsDownloadSlot) releaseDownloadSlot();
  }
}
