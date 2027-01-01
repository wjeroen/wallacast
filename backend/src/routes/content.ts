import express from 'express';
import path from 'path';
import { JSDOM } from 'jsdom';
import archiver from 'archiver';
import { query } from '../database/db.js';
import { fetchArticleContent, browserPageAddress, type ArticleContent, type BrowserPage, normalizeEAForumUrl, flattenEmailTables, normalizeTweetEmbeds, normalizeSidenotes, ArticleUnavailableError } from '../services/article-fetcher.js';
import { isXPostUrl } from '../services/x-post.js';
import { isProgressId, setFetchProgress, getFetchProgress, clearFetchProgress } from '../services/fetch-progress.js';
// CHANGED: Removed unused 'extractArticleContent' from import
import { generateAudioForContent } from '../services/openai-tts.js';
import { generateSummaryForContent, summarizeAfterTranscript } from '../services/summarizer.js';
import { transcribeWithTimestamps, measureEpisodeLoudness } from '../services/transcription.js';
import { withPlaybackGain, audioCopyIds } from '../services/loudness.js';
import { getUserSetting } from '../services/ai-providers.js';
import { generateLLMAlignment } from '../services/llm-alignment.js';
import { deleteAudioFile } from '../services/audio-storage.js';
import { summaryAudioKey, generateSummaryAudioForContent } from '../services/summary-audio.js';
import { withAudioToken, audioToken } from '../services/audio-token.js';
import { shouldCachePodcastHost } from '../services/podcast-cache.js';
import { archiveItems, unarchiveItems } from '../services/archive.js';
import { snapshotContentVersion } from '../services/content-versions.js';
import { freshFeedItemDescription } from '../services/podcast-service.js';
import { normalizeTag, normalizeTagList, findReservedTags } from '../services/tags.js';
import { findItem } from '../services/url-match.js';
import { sourceUrls, youtubeVideoId, youtubeWatchUrl } from '../shared/format.js';
import { fetchYouTubeComments, fetchYouTubeMetadata, youtubeApiKey, YouTubeUnavailableError } from '../services/youtube.js';
import { refreshVideoDetails } from '../services/youtube-refresh.js';
import { transcribeYouTubeVideo } from '../services/video-transcript.js';
import { shapeTokenAdd, tokenBulk, lookupFeedItem, parseHttpUrl, parsePositiveInt, limitRefusal, existingItemIdForUrl } from '../services/token-actions.js';
import { autoAudioSkipReason, audioEstimate, audioFields, AUDIO_IN_FLIGHT } from '../services/auto-audio.js';
import { LIST_TEXT_CHARS } from '../config/processing.js';
import { resolveGeneration, reserveMinutes, reserveItem, logChanges, summaryMinutes, episodeSummaryMinutes, commentChars, plainTextChars, episodeMinutes, SUMMARY_AUDIO_MINUTES } from '../services/token-limits.js';
import { spokenLanguageFor } from '../services/narration-language.js';
import { bookmarkTexts, carryMarks, setHtmlMarks } from '../services/highlights.js';
import { cleanRefs, cleanRanges, withRange, withoutRangeAt } from '../shared/highlights.js';
import { MARKDOWN_ITEM_COLUMNS, loadCopyContentOptions, renderItemMarkdown, shortDescription, markdownFileName, uniqueFileName } from '../services/markdown-export.js';

const router = express.Router();

/** What a failed article fetch answers: the fetcher's own reason, and for a page that the server
 *  cannot read (ArticleUnavailableError) the address of its archived copy. */
function fetchFailure(error: Error): { error: string; archive_url?: string } {
  if (!(error instanceof ArticleUnavailableError)) return { error: `Could not fetch this article. ${error.message}` };
  return { error: error.message, ...(error.archiveUrl ? { archive_url: error.archiveUrl } : {}) };
}

// Strip <script>/<style> (and javascript: URLs) from edited HTML before storing it.
// The frontend's markdownToHtml already strips these; this is defense-in-depth because
// the result is rendered with dangerouslySetInnerHTML.
function sanitizeEditedHtml(html: string): string {
  if (!html) return '';
  const dom = new JSDOM(html);
  const doc = dom.window.document;
  doc.querySelectorAll('script, style').forEach((el) => el.remove());
  doc.querySelectorAll('a[href], img[src]').forEach((el) => {
    for (const attr of ['href', 'src']) {
      const val = el.getAttribute(attr);
      if (val && /^\s*javascript:/i.test(val)) el.removeAttribute(attr);
    }
  });
  return doc.body.innerHTML;
}

// Get all content items (excluding audio_data for performance)
router.get('/', async (req, res) => {
  try {
    const { type, archived, starred } = req.query;

    // Exclude large columns (html_content, comments, transcript) for performance. Word timings
    // are sent only as has_word_timings: the full transcript_words of every item (23 MB stored,
    // several times that as objects) was read and serialized on every library load, twice per
    // load (2026-10-18). The text is cut to LIST_TEXT_CHARS, its full length in content_chars.
    // Opening an item fetches the full item, timings included (GET /:id).
    // Use stored comment_count_total (includes nested replies)
    let sql = `SELECT id, type, title, url, LEFT(content, ${LIST_TEXT_CHARS}) AS content, length(content) AS content_chars, author, description, preview_picture, audio_url, duration, file_size, podcast_id, podcast_show_name, episode_number, published_at, is_starred, is_archived, tags, playback_position, playback_speed, last_played_at, created_at, updated_at, generation_status, generation_progress, generation_error, current_operation, tts_chunks, (transcript_words IS NOT NULL) AS has_word_timings, karma, agree_votes, disagree_votes, summary, summary_status, summary_generated_at, summary_error, summary_audio_url, summary_audio_duration, summary_audio_status, summary_audio_error, summary_audio_generated_at, summary_playback_position, heard_at, summary_heard_at, COALESCE(comment_count_total, 0) AS comment_count, view_count::float8 AS view_count, embed_blocked, loudness_lufs FROM content_items WHERE user_id = $1`;
    const params: any[] = [req.user!.userId];
    let paramCount = 2;

    if (type) {
      sql += ` AND type = $${paramCount}`;
      params.push(type);
      paramCount++;
    }

    if (archived !== undefined) {
      sql += ` AND is_archived = $${paramCount}`;
      params.push(archived === 'true');
      paramCount++;
    }

    if (starred !== undefined) {
      sql += ` AND is_starred = $${paramCount}`;
      params.push(starred === 'true');
      paramCount++;
    }

    sql += ' ORDER BY created_at DESC';
    
    const result = await query(sql, params);
    const copies = await audioCopyIds();
    res.json(result.rows.map((row: any) => withPlaybackGain(withAudioToken(row), copies)));
  } catch (error) {
    console.error('Error fetching content:', error);
    res.status(500).json({ error: 'Failed to fetch content' });
  }
});

// Batch generation-status poll. Returns ONLY the tiny status fields for many items
// in a single request (a few hundred bytes total). The library polls this every 2s
// while items are generating, instead of calling GET /:id per item.
//
// WHY THIS EXISTS: GET /:id returns the FULL item (transcript, 9,000+ word-level
// timestamps, alignment, comments), roughly 0.5MB for a transcribed podcast. Polling
// that per item every 2s is the same class of bug as the 80GB data incident (see
// ARCHITECTURE.md "Performance Optimizations"). The full item is still fetched once, at
// completion, via GET /:id (the frontend's refreshItem). Keep this endpoint lean,
// never add large columns (transcript_words, content_alignment, comments, html_content).
//
// IMPORTANT: a POST so it can take a list of ids in the body without colliding with
// the GET '/:id' route below. Defined before '/:id' to mirror the audio-error-log convention.
router.post('/status', async (req, res) => {
  try {
    const { ids } = req.body;
    if (!Array.isArray(ids) || ids.length === 0) {
      return res.json([]);
    }
    // Coerce to integers, drop junk, and cap to a sane batch size.
    const safeIds = ids
      .map((id: any) => parseInt(id, 10))
      .filter((id: number) => Number.isFinite(id))
      .slice(0, 500);
    if (safeIds.length === 0) {
      return res.json([]);
    }
    const result = await query(
      `SELECT id, generation_status, generation_progress, generation_error, current_operation, summary_status, summary_audio_status
         FROM content_items
        WHERE user_id = $1 AND id = ANY($2::int[])`,
      [req.user!.userId, safeIds]
    );
    res.json(result.rows);
  } catch (error) {
    console.error('Error fetching content statuses:', error);
    res.status(500).json({ error: 'Failed to fetch content statuses' });
  }
});

// ---------------------------------------------------------------------------
// Read surface for outside tools (the Obsidian "Wallacast overview", "Wallacast import" and
// "Wallacast import checked" commands, see implementation-plans/obsidian-article-import.md,
// and API_TOKENS.md). An API token with read_library may call these routes and GET
// /summaries (TOKEN_ROUTES in services/api-tokens.ts). They change nothing and trigger
// nothing: no audio, no summary, no fetch.
// ---------------------------------------------------------------------------

// Lean library index: one small row per item, every item, newest first. Obsidian groups
// and filters on its side. As lean as POST /status on purpose: GET / ships each item's full
// plain text plus tts_chunks and transcript_words, far too heavy for a phone on every overview
// refresh (the 80GB-incident class of problem). Never content, html_content, comments,
// transcript, transcript_words, tts_chunks, or content_alignment here. `url` and `alt_url`
// are exactly what Copy content writes into `source` and `alt-source` (null for synthetic
// wallacast:// ones), and `description` is plain text cut to 300 characters.
//
// `has_transcript` (every row, a boolean) is true exactly when the item's Copy content export
// carries a "## Transcript" section (exportHasTranscript in shared/markdown.ts): a podcast
// episode whose transcript holds text. Always false for articles and texts, whose export never
// has the section. It is computed without reading the transcript: octet_length() takes the
// size from the value's header or TOAST pointer and never fetches the text ("We need not
// detoast the input at all", textoctetlen in PostgreSQL's varlena.c). Transcripts are not
// stored whitespace-only (see transcribeWithTimestamps and Wallabag sync), and the regex for
// any older short whitespace-only value only runs on transcripts of at most 1,000 bytes, which
// cost nothing to read.
// Defined before GET /:id so 'index' is never read as an id.
router.get('/index', async (req, res) => {
  try {
    const result = await query(
      `SELECT id, type, title, url, author, published_at, created_at, updated_at, tags,
              is_starred, is_archived, summary_status, karma, podcast_show_name, audio_url,
              heard_at, summary_heard_at, duration, generation_status,
              COALESCE(comment_count_total, 0) AS comment_count,
              LEFT(description, 1500) AS description,
              COALESCE(type IN ('podcast_episode', 'video')
                AND octet_length(transcript) > 0
                AND (octet_length(transcript) > 1000 OR transcript ~ '[^[:space:]]'), false
              ) AS has_transcript
         FROM content_items
        WHERE user_id = $1
        ORDER BY created_at DESC`,
      [req.user!.userId]
    );
    res.json(result.rows.map(({ duration, generation_status, ...row }) => {
      const { source, altSource } = sourceUrls(row.url);
      return {
        ...row,
        ...audioFields({ type: row.type, audio_url: row.audio_url, duration, generation_status }),
        url: source,
        alt_url: altSource,
        // A podcast episode has no article URL, so its media file IS its address, and it is
        // the `audio` property of an exported note. Same guard as buildFrontmatter, so the
        // two always carry the same value. Our own generated narration (articles and texts,
        // an internal /api/content/... path) is never exposed here.
        audio_url: row.type === 'podcast_episode' && /^https?:\/\//i.test(row.audio_url || '')
          ? row.audio_url
          : null,
        description: shortDescription(row.description),
      };
    }));
  } catch (error) {
    console.error('Error building content index:', error);
    res.status(500).json({ error: 'Failed to build content index' });
  }
});

// "Copy content" as JSON: the item's small fields plus `markdown`, rendered server-side with
// the caller's Copy & export settings, byte-identical to the Copy content button (see
// services/markdown-export.ts). Shared by the two Markdown routes below.
async function sendItemMarkdown(
  res: express.Response,
  userId: number,
  id: number,
  match?: { by: string; value: string }
) {
  const result = await query(
    `SELECT ${MARKDOWN_ITEM_COLUMNS}, generation_status, comment_source, image_alt_text_data FROM content_items WHERE id = $1 AND user_id = $2`,
    [id, userId]
  );
  if (result.rows.length === 0) {
    return res.status(404).json({ error: 'Content not found' });
  }
  const { generation_status, comment_source, image_alt_text_data, ...row } = result.rows[0];
  const opts = await loadCopyContentOptions(userId);
  // What audio made now would hold and cost (articles and texts only), see audioEstimate
  const estimate = row.type === 'article' || row.type === 'text'
    ? await audioEstimate({ ...row, user_id: userId, comment_source, image_alt_text_data, comment_count_total: row.comment_count })
    : { narrated_chars: null, audio_minutes: null, comments_narrated: null };
  const { source, altSource } = sourceUrls(row.url);
  res.json({
    id: row.id,
    title: row.title,
    author: row.author,
    published_at: row.published_at,
    url: source,
    alt_url: altSource,
    audio_url: row.type === 'podcast_episode' && /^https?:\/\//i.test(row.audio_url || '')
      ? row.audio_url
      : null,
    // Which identifier found this item ('url', 'audio' or 'title') and the exact value that
    // did, so the caller can tell whether the note's `source`, its `alt-source`, its `audio`
    // or merely its title resolved, and warn on that last one. Absent on the by-id route.
    ...(match ? { matched_by: match.by, matched_value: match.value } : {}),
    tags: row.tags || [],
    is_starred: row.is_starred,
    is_archived: row.is_archived,
    summary_status: row.summary_status,
    ...audioFields({ type: row.type, audio_url: row.audio_url, duration: row.duration, generation_status }),
    ...estimate,
    markdown: renderItemMarkdown(row, opts),
  });
}

// GET /markdown?url=... - The Copy content Markdown of the library item a note describes.
// The vault identifies an item by what the note carries, never by an internal id, and which
// property that is depends on the item:
//
//   ?url=<source>&url=<alt-source>   an article. `url` may be repeated (at most 10) because
//                                    a note can hold two addresses for one article: a
//                                    crosspost living on both the EA Forum and Substack, or
//                                    the real article with the archive mirror Wallacast read.
//   ?audio=<audio>                   a podcast episode. Episodes are stored with NO url at
//                                    all, so the media file from the note's `audio` property
//                                    is the only address they have.
//   ?title=<title>                   a pasted text, which has neither. The weak last resort,
//                                    an exact title match.
//
// All three may be combined and repeated: send everything the note has. They are tried
// url, then audio, then title, and in the given order within each kind, so `source` wins
// over `alt-source`. The response says which one answered (`matched_by`, `matched_value`).
// Exact match first, then the normalised forms (see services/url-match.ts). An article
// added twice resolves to the copy that is not archived, then the newest.
// Defined before GET /:id so 'markdown' is never read as an id.
router.get('/markdown', async (req, res) => {
  try {
    const listParam = (raw: unknown): string[] =>
      (Array.isArray(raw) ? raw : [raw])
        .filter((v): v is string => typeof v === 'string')
        .map((v) => v.trim())
        .filter(Boolean)
        .slice(0, 10);

    const urls = listParam(req.query.url);
    const audioUrls = listParam(req.query.audio);
    const titles = listParam(req.query.title);
    if (urls.length + audioUrls.length + titles.length === 0) {
      return res.status(400).json({ error: 'A url, audio or title query parameter is required' });
    }
    // Episodes have a null url, so the candidate set can no longer be narrowed to rows that
    // have one. Still four small columns per item.
    const candidates = await query(
      `SELECT id, url, audio_url, title, is_archived, created_at
         FROM content_items WHERE user_id = $1`,
      [req.user!.userId]
    );
    const match = findItem(candidates.rows, { urls, audioUrls, titles });
    if (!match) {
      const single = urls.length + audioUrls.length + titles.length === 1;
      return res.status(404).json({
        error: single && urls.length === 1
          ? 'No item in your library has this URL'
          : 'No item in your library matches what this note carries',
      });
    }
    await sendItemMarkdown(res, req.user!.userId, match.item.id, { by: match.by, value: match.value });
  } catch (error) {
    console.error('Error rendering content markdown by URL:', error);
    if (!res.headersSent) res.status(500).json({ error: 'Failed to render content markdown' });
  }
});

// GET /markdown-zip?ids=1,2,3 - Bulk Copy content: one zip with one Markdown file per selected
// item, each byte-identical to that item's Copy content. Used by the library's bulk bar. A GET
// with the ids in the query, so the read-only demo can use it too: it reads and changes
// nothing. Items are fetched a few at a time and appended as they render, so a 500-item
// selection never sits in memory at once. Ids that are not the caller's are skipped.
// Defined before GET /:id so 'markdown-zip' is never read as an id.
router.get('/markdown-zip', async (req, res) => {
  try {
    const raw = typeof req.query.ids === 'string' ? req.query.ids : '';
    const ids = Array.from(new Set(
      raw.split(',').map((s) => parseInt(s.trim(), 10)).filter((n) => Number.isFinite(n) && n > 0)
    ));
    if (ids.length === 0) {
      return res.status(400).json({ error: 'ids must be a comma-separated list of content ids' });
    }
    if (ids.length > 500) {
      return res.status(400).json({ error: 'At most 500 items per zip' });
    }
    const userId = req.user!.userId;
    const opts = await loadCopyContentOptions(userId);

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="wallacast-copy-content-${new Date().toISOString().slice(0, 10)}.zip"`);
    const archive = archiver('zip', { zlib: { level: 6 } });
    archive.on('error', (err) => {
      console.error('[markdown-zip] archive error:', err);
      if (!res.headersSent) res.status(500).json({ error: 'Failed to build the zip' });
      else res.end();
    });
    archive.pipe(res);

    const used = new Set<string>();
    let added = 0;
    const CHUNK = 10;
    for (let i = 0; i < ids.length; i += CHUNK) {
      const chunk = ids.slice(i, i + CHUNK);
      const result = await query(
        `SELECT ${MARKDOWN_ITEM_COLUMNS} FROM content_items WHERE user_id = $1 AND id = ANY($2::int[])`,
        [userId, chunk]
      );
      const byId = new Map<number, any>(result.rows.map((r: any) => [r.id, r]));
      for (const id of chunk) {
        const row = byId.get(id);
        if (!row) continue;
        archive.append(renderItemMarkdown(row, opts), { name: uniqueFileName(markdownFileName(row.title), used) });
        added++;
      }
    }
    console.log(`[markdown-zip] user=${userId} requested=${ids.length} added=${added}`);
    await archive.finalize();
  } catch (error) {
    console.error('Error building markdown zip:', error);
    if (!res.headersSent) res.status(500).json({ error: 'Failed to build the zip' });
    else res.end();
  }
});

// GET /:id/markdown - The same, by id.
router.get('/:id/markdown', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) {
      return res.status(400).json({ error: 'Invalid content id' });
    }
    await sendItemMarkdown(res, req.user!.userId, id);
  } catch (error) {
    console.error('Error rendering content markdown:', error);
    if (!res.headersSent) res.status(500).json({ error: 'Failed to render content markdown' });
  }
});

// GET /summaries?ids=1,2,3 - Only the summaries of the given items, for an outside tool that
// judges many items without reading their full text (API_TOKENS.md). At most
// SUMMARIES_MAX_IDS ids, the caller's own items only, in the order asked, unknown ids left out.
// `summary` and `comment_summary` are the stored texts, null when an item has none
// (`summary_status` says whether one is being made, failed, or was skipped because of an API
// token's limits, and `summary_error` why). `url` is the item's source address as the index
// gives it. Read-only. Defined before GET /:id.
const SUMMARIES_MAX_IDS = 200;
router.get('/summaries', async (req, res) => {
  try {
    const raw = typeof req.query.ids === 'string' ? req.query.ids : '';
    const ids = Array.from(new Set(
      raw.split(',').map((s) => s.trim()).filter((s) => /^\d+$/.test(s)).map((s) => parseInt(s, 10)).filter((n) => n > 0)
    ));
    if (ids.length === 0) {
      return res.status(400).json({ error: 'ids must be a comma-separated list of content ids' });
    }
    if (ids.length > SUMMARIES_MAX_IDS) {
      return res.status(400).json({ error: `At most ${SUMMARIES_MAX_IDS} ids per request` });
    }
    const result = await query(
      `SELECT id, type, title, url, summary_status, summary_error, summary, comment_summary, summary_generated_at
         FROM content_items WHERE user_id = $1 AND id = ANY($2::int[])`,
      [req.user!.userId, ids]
    );
    const byId = new Map<number, any>(result.rows.map((r: any) => [r.id, r]));
    const items = ids
      .map((id) => byId.get(id))
      .filter(Boolean)
      .map((r) => ({
        id: r.id,
        type: r.type,
        title: r.title,
        url: sourceUrls(r.url).source,
        summary_status: r.summary_status,
        summary_error: r.summary_status === 'failed' || r.summary_status === 'skipped' ? r.summary_error ?? null : null,
        summary: r.summary ?? null,
        comment_summary: r.comment_summary ?? null,
        summary_generated_at: r.summary_generated_at ?? null,
      }));
    res.json({ items });
  } catch (error) {
    console.error('Error reading summaries:', error);
    res.status(500).json({ error: 'Failed to read summaries' });
  }
});

// Debug endpoint: receives audio errors from the frontend and logs them to Railway.
// IMPORTANT: must be defined before '/:id' so Express doesn't treat 'audio-error-log' as an id.
router.post('/audio-error-log', (req, res) => {
  const { contentId, contentType, audioUrl, errorCode, errorMessage, networkState, readyState, showName } = req.body;
  const errorNames: Record<number, string> = { 1: 'ABORTED', 2: 'NETWORK', 3: 'DECODE', 4: 'SRC_NOT_SUPPORTED' };
  console.log(
    `[AudioError] type=${contentType} id=${contentId} show="${showName}" ` +
    `code=${errorCode}(${errorNames[errorCode] ?? 'unknown'}) ` +
    `networkState=${networkState} readyState=${readyState} ` +
    `msg="${errorMessage}" url=${audioUrl}`
  );
  res.json({ ok: true });
});

// Debug endpoint: the steps of moving on to the next item (frontend playback-log.ts), one
// [Playback] line each in the Railway logs, so a stop shows where the chain ended.
// Only short plain values are printed, and none of them come from the item's text.
// IMPORTANT: must be defined before '/:id', like audio-error-log.
router.post('/playback-log', (req, res) => {
  const { event, fields } = req.body || {};
  if (typeof event !== 'string' || !/^[a-z-]{1,24}$/.test(event)) {
    return res.status(400).json({ error: 'Unknown event' });
  }
  const parts: string[] = [];
  if (fields && typeof fields === 'object') {
    for (const [key, value] of Object.entries(fields).slice(0, 20)) {
      if (!/^[a-zA-Z]{1,12}$/.test(key) || value === null || value === undefined) continue;
      if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') continue;
      const text = String(value).replace(/[\r\n"]/g, ' ').slice(0, 80);
      parts.push(`${key}=${/\s/.test(text) ? `"${text}"` : text}`);
    }
  }
  console.log(`[Playback] user=${req.user!.userId} ${event} ${parts.join(' ')}`);
  res.json({ ok: true });
});

// Bulk actions on many items at once (used by the library's Select mode).
// IMPORTANT: defined before '/:id'-shaped routes so Express matches the literal path first.
// No transaction on purpose: query() has a connection-retry wrapper (see the wipe-all comment
// history). Every statement here is idempotent, so retrying the same request heals any
// partial state instead of corrupting it. This matches how PATCH /:id behaves.
router.post('/bulk', async (req, res) => {
  try {
    // An API token may only add existing tags, star and unstar, and every change it makes is
    // logged so Settings can undo it (services/token-actions.ts).
    if (req.apiToken) {
      const r = await tokenBulk(req.apiToken, req.body);
      return res.status(r.status).json(r.json);
    }
    const userId = req.user!.userId;
    const { action, ids } = req.body as { action?: string; ids?: unknown };

    const ACTIONS = ['star', 'unstar', 'archive', 'unarchive', 'delete', 'remove_audio', 'remove_summary', 'add_tags', 'remove_tags'];
    if (!action || !ACTIONS.includes(action)) {
      return res.status(400).json({ error: 'Invalid action' });
    }
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > 500 || !ids.every(n => Number.isInteger(n))) {
      return res.status(400).json({ error: 'ids must be a non-empty array of integers (max 500)' });
    }

    let affected = 0;

    if (action === 'add_tags' || action === 'remove_tags') {
      // Same validation as the single-item PATCH: reserved tags rejected, the rest
      // normalized. Tag changes must reach Wallabag, so the push flag is set (the push
      // PATCH replaces the entry's whole tag set). `affected` counts only rows that
      // actually changed: adds skip items already carrying every tag, removes skip items
      // carrying none of them.
      const rawTags = (req.body as { tags?: unknown }).tags;
      if (!Array.isArray(rawTags) || rawTags.length === 0 || rawTags.length > 20) {
        return res.status(400).json({ error: 'tags must be a non-empty array of strings (max 20)' });
      }
      const reserved = findReservedTags(rawTags);
      if (reserved.length > 0) {
        return res.status(400).json({
          error: `Reserved tag(s): ${reserved.join(', ')}. Type tags are set automatically and nosync is managed in Wallabag.`,
        });
      }
      const tagList = normalizeTagList(rawTags);
      if (tagList.length === 0) {
        return res.status(400).json({ error: 'No valid tags given' });
      }
      if (action === 'add_tags') {
        const r = await query(
          `UPDATE content_items
              SET tags = ARRAY(SELECT DISTINCT x FROM unnest(COALESCE(tags, '{}') || $3::text[]) x ORDER BY x),
                  updated_at = NOW(), wallabag_needs_push = TRUE
            WHERE user_id = $1 AND id = ANY($2::int[]) AND NOT (COALESCE(tags, '{}') @> $3::text[])`,
          [userId, ids, tagList]
        );
        affected = r.rowCount ?? 0;
      } else {
        const r = await query(
          `UPDATE content_items
              SET tags = ARRAY(SELECT x FROM unnest(COALESCE(tags, '{}')) x WHERE NOT (x = ANY($3::text[]))),
                  updated_at = NOW(), wallabag_needs_push = TRUE
            WHERE user_id = $1 AND id = ANY($2::int[]) AND COALESCE(tags, '{}') && $3::text[]`,
          [userId, ids, tagList]
        );
        affected = r.rowCount ?? 0;
      }
    }

    if (action === 'star' || action === 'unstar') {
      // Starred/archived state must reach Wallabag, so set the explicit push flag instead of relying on an updated_at vs wallabag_updated_at comparison (those columns run on different clocks).
      const r = await query(
        `UPDATE content_items SET is_starred = $3, updated_at = NOW(), wallabag_needs_push = TRUE
         WHERE user_id = $1 AND id = ANY($2::int[])`,
        [userId, ids, action === 'star']
      );
      affected = r.rowCount ?? 0;
    }

    // Archiving keeps the generated audio for 7 days, see services/archive.ts
    if (action === 'archive') {
      affected = (await archiveItems(userId, ids)).length;
    }

    if (action === 'unarchive') {
      affected = (await unarchiveItems(userId, ids)).length;
    }

    if (action === 'remove_audio') {
      // Mirrors the per-item "remove audio" field list. The type guard ensures podcast
      // episodes are never touched. Their audio_url is the source media, not generated.
      const r = await query(
        `UPDATE content_items
         SET audio_data = NULL, audio_url = NULL, duration = NULL, file_size = NULL, content_alignment = NULL,
             transcript = NULL, transcript_words = NULL, tts_chunks = NULL,
             generation_status = 'idle', generation_progress = 0,
             generation_error = NULL, current_operation = NULL, updated_at = NOW()
         WHERE user_id = $1 AND id = ANY($2::int[]) AND type IN ('article', 'text')
         RETURNING id`,
        [userId, ids]
      );
      for (const row of r.rows) await deleteAudioFile(row.id);
      affected = r.rowCount ?? 0;
    }

    if (action === 'remove_summary') {
      // Summary audio narrates the summary, so it goes with it (columns + disk file).
      const r = await query(
        `UPDATE content_items
         SET summary = NULL, comment_summary = NULL, summary_status = 'idle',
             summary_generated_at = NULL,
             summary_audio_url = NULL, summary_audio_duration = NULL, summary_audio_status = 'idle',
             summary_audio_error = NULL, summary_audio_generated_at = NULL, summary_playback_position = 0,
             updated_at = NOW()
         WHERE user_id = $1 AND id = ANY($2::int[])
         RETURNING id`,
        [userId, ids]
      );
      await Promise.allSettled(r.rows.map((row) => deleteAudioFile(summaryAudioKey(row.id))));
      affected = r.rowCount ?? 0;
    }

    if (action === 'delete') {
      // Mirrors DELETE /:id: collect Wallabag ids first, delete locally, then fire-and-forget
      // the Wallabag deletions (non-blocking, failures only logged).
      const wb = await query(
        `SELECT wallabag_id FROM content_items
         WHERE user_id = $1 AND id = ANY($2::int[]) AND wallabag_id IS NOT NULL`,
        [userId, ids]
      );
      const r = await query(
        `DELETE FROM content_items WHERE user_id = $1 AND id = ANY($2::int[]) RETURNING id`,
        [userId, ids]
      );
      affected = r.rowCount ?? 0;
      // Delete each item's on-disk audio file too, otherwise the mp3s orphan on the /data volume.
      // Run the unlinks in parallel instead of one-at-a-time. allSettled so a single failed
      // deletion never aborts the others or fails the request (deleteAudioFile is best-effort).
      await Promise.allSettled(r.rows.flatMap((row) => [
        deleteAudioFile(row.id),
        deleteAudioFile(summaryAudioKey(row.id)),
      ]));
      if (wb.rows.length > 0) {
        const { deleteFromWallabag } = await import('../services/wallabag-sync.js');
        for (const row of wb.rows) {
          deleteFromWallabag(userId, row.wallabag_id).catch(err => {
            console.error(`[bulk] Wallabag delete failed (ID: ${row.wallabag_id}):`, err);
          });
        }
      }
    }

    console.log(`[bulk] user=${userId} action=${action} ids=${ids.length} affected=${affected}`);
    res.json({ affected });
  } catch (error) {
    console.error('Error in bulk action:', error);
    res.status(500).json({ error: 'Failed to perform bulk action' });
  }
});

// Every tag in use with its item count, for the Settings "Manage tags" list. Registered
// before GET /:id so 'tags' is never read as an item id.
router.get('/tags/all', async (req, res) => {
  try {
    const r = await query(
      `SELECT t AS tag, COUNT(*)::int AS count
         FROM content_items, unnest(tags) AS t
        WHERE user_id = $1
        GROUP BY t
        ORDER BY count DESC, tag ASC`,
      [req.user!.userId]
    );
    res.json({ tags: r.rows });
  } catch (error) {
    console.error('Error listing tags:', error);
    res.status(500).json({ error: 'Failed to list tags' });
  }
});

// Library-wide tag rename. Every item swaps the label (deduplicated in case the target tag
// was already present), and the push flag re-asserts each entry's new tag set in Wallabag.
// The old label itself is then removed from Wallabag fire-and-forget, so it does not linger
// in Wallabag's tag list.
router.post('/tags/rename', async (req, res) => {
  try {
    const userId = req.user!.userId;
    const from = normalizeTag((req.body as { from?: unknown }).from);
    const to = normalizeTag((req.body as { to?: unknown }).to);
    if (!from || !to) {
      return res.status(400).json({ error: 'Both the current and the new tag name are required' });
    }
    if (from === to) {
      return res.status(400).json({ error: 'The new name is the same as the current one' });
    }
    const reserved = findReservedTags([from, to]);
    if (reserved.length > 0) {
      return res.status(400).json({ error: `Reserved tag(s): ${reserved.join(', ')}.` });
    }
    const r = await query(
      `UPDATE content_items
          SET tags = ARRAY(SELECT DISTINCT x FROM unnest(array_replace(tags, $2, $3)) x ORDER BY x),
              updated_at = NOW(), wallabag_needs_push = TRUE
        WHERE user_id = $1 AND tags @> ARRAY[$2]::text[]`,
      [userId, from, to]
    );
    const affected = r.rowCount ?? 0;
    if (affected > 0) {
      const { deleteTagLabelFromWallabag } = await import('../services/wallabag-sync.js');
      deleteTagLabelFromWallabag(userId, from).catch((err) => {
        console.error(`[tags] Wallabag label cleanup failed for "${from}":`, err);
      });
    }
    console.log(`[tags] user=${userId} rename "${from}" -> "${to}" affected=${affected}`);
    res.json({ affected });
  } catch (error) {
    console.error('Error renaming tag:', error);
    res.status(500).json({ error: 'Failed to rename tag' });
  }
});

// Library-wide tag delete: the label leaves every item, the push flag re-asserts each
// entry's set, and the label is removed from Wallabag fire-and-forget.
router.post('/tags/remove', async (req, res) => {
  try {
    const userId = req.user!.userId;
    const tag = normalizeTag((req.body as { tag?: unknown }).tag);
    if (!tag) {
      return res.status(400).json({ error: 'A tag name is required' });
    }
    if (findReservedTags([tag]).length > 0) {
      return res.status(400).json({ error: `"${tag}" is a reserved tag.` });
    }
    const r = await query(
      `UPDATE content_items
          SET tags = array_remove(tags, $2), updated_at = NOW(), wallabag_needs_push = TRUE
        WHERE user_id = $1 AND tags @> ARRAY[$2]::text[]`,
      [userId, tag]
    );
    const affected = r.rowCount ?? 0;
    if (affected > 0) {
      const { deleteTagLabelFromWallabag } = await import('../services/wallabag-sync.js');
      deleteTagLabelFromWallabag(userId, tag).catch((err) => {
        console.error(`[tags] Wallabag label cleanup failed for "${tag}":`, err);
      });
    }
    console.log(`[tags] user=${userId} delete "${tag}" affected=${affected}`);
    res.json({ affected });
  } catch (error) {
    console.error('Error deleting tag:', error);
    res.status(500).json({ error: 'Failed to delete tag' });
  }
});

// Get single content item (includes large columns needed for display)
// What a slow article fetch for the Add tab is doing (see services/fetch-progress.ts)
// GET /preview?url= or ?feed_item_id= - Read an article without saving it: the page is fetched
// exactly as an add would fetch it, and answered as the Markdown Copy content would give for
// it under the caller's Copy & export settings. Nothing is stored. Meant for an API token that
// helps decide what to add (a feed item's teaser is often too short to judge). For a token a
// read counts against its item limits like an add, and a free url needs add_any (add_feed
// tokens pass a feed_item_id). The read-only demo may not use it: it would make the public
// demo an open fetcher. Defined before GET /:id.
router.get('/preview', async (req, res) => {
  try {
    if (req.user!.demo) {
      return res.status(403).json({ error: 'This action is not available in the read-only demo.', demo: true });
    }
    const token = req.apiToken;
    let url: string | null = null;
    if (req.query.feed_item_id !== undefined) {
      const id = parsePositiveInt(req.query.feed_item_id);
      if (!id) return res.status(400).json({ error: 'feed_item_id must be a positive whole number' });
      const item = await lookupFeedItem(req.user!.userId, id);
      if (!item) return res.status(404).json({ error: 'No item in your feeds has this feed_item_id' });
      if (item.item_type !== 'article' || !item.url) {
        return res.status(400).json({ error: 'Only feed articles have a page to read. An episode has its description in the feed.' });
      }
      url = item.url;
    } else {
      if (token && !token.permissions.includes('add_any')) {
        return res.status(403).json({ error: 'This token may only read items from your feed. Send a feed_item_id.' });
      }
      url = parseHttpUrl(req.query.url);
      if (!url) return res.status(400).json({ error: 'A url (http or https) or a feed_item_id is required' });
    }
    if (token) {
      const reserved = await reserveItem(token, 'read', 'preview');
      if (!reserved.ok) {
        const r = limitRefusal(reserved);
        return res.status(r.status).json({ error: r.error, ...r.extra });
      }
    }
    let articleData;
    try {
      articleData = await fetchArticleContent(normalizeEAForumUrl(url));
    } catch (fetchError) {
      console.error('Preview fetch failed:', fetchError);
      return res.status(502).json({
        ...fetchFailure(fetchError as Error),
      });
    }
    // The row an add would have stored, shaped like MARKDOWN_ITEM_COLUMNS, never saved.
    const now = new Date();
    const row = {
      id: 0, type: 'article', title: articleData.title || 'Untitled Article', url,
      content: articleData.content, html_content: articleData.cleaned_html,
      author: articleData.author || articleData.byline || null, description: articleData.excerpt || null,
      audio_url: null, transcript: null, transcript_words: null, duration: null, podcast_id: null,
      podcast_show_name: null, published_at: articleData.published_date || null, is_starred: false,
      is_archived: false, tags: [], created_at: now, updated_at: now, karma: articleData.karma ?? null,
      comments: articleData.comments || [], summary: null, comment_summary: null, summary_status: 'idle',
      summary_audio_url: null, comment_count: articleData.comment_count_total || 0,
    };
    const markdown = renderItemMarkdown(row, await loadCopyContentOptions(req.user!.userId));
    // What audio would hold and cost once added, under today's settings (see audioEstimate)
    const estimate = await audioEstimate({
      user_id: req.user!.userId, url, content: row.content, html_content: row.html_content,
      comments: row.comments, comment_source: articleData.comment_source || null,
      comment_count_total: row.comment_count,
    });
    res.json({
      title: row.title,
      author: row.author,
      published_at: row.published_at,
      url,
      comment_count: row.comment_count,
      ...estimate,
      markdown,
    });
  } catch (error) {
    console.error('Error reading an article without saving:', error);
    if (!res.headersSent) res.status(500).json({ error: 'Failed to read this article' });
  }
});

router.get('/fetch-progress/:id', (req, res) => {
  const { id } = req.params;
  if (!isProgressId(id)) {
    return res.status(400).json({ error: 'Invalid progress id' });
  }
  res.json({ text: getFetchProgress(id, req.user!.userId) });
});

// The bookmarks (highlights) of every item that has them, for the library's Bookmarks filter:
//   [{ id, bookmarks: [{ text, at? }] }], in the order of the text
// `at` is the second a podcast's or video's mark starts at. The list (GET /) leaves them out,
// because finding them reads the full text of the articles with marks.
router.get('/bookmarks', async (req, res) => {
  try {
    const userId = req.user!.userId;
    const [articles, ranges] = await Promise.all([
      query(
        `SELECT id, html_content FROM content_items
         WHERE user_id = $1 AND type IN ('article', 'text') AND html_content LIKE '%<mark>%'`,
        [userId]
      ),
      // The words that start inside a mark. The 0.001 is EPSILON in shared/highlights.ts.
      query(
        `SELECT c.id, (r->>'from')::float8 AS at,
                (SELECT string_agg(btrim(w.word->>'word'), ' ' ORDER BY w.n)
                 FROM jsonb_array_elements(c.transcript_words) WITH ORDINALITY AS w(word, n)
                 WHERE (w.word->>'start')::float8 BETWEEN (r->>'from')::float8 - 0.001 AND (r->>'to')::float8 + 0.001) AS text
         FROM content_items c, jsonb_array_elements(c.highlights) AS r
         WHERE c.user_id = $1 AND c.type IN ('podcast_episode', 'video')
           AND jsonb_typeof(c.highlights) = 'array' AND jsonb_typeof(c.transcript_words) = 'array'
         ORDER BY c.id, at`,
        [userId]
      ),
    ]);
    const byItem = new Map<number, Array<{ text: string; at?: number }>>();
    for (const row of articles.rows) {
      const texts = bookmarkTexts(row.html_content);
      if (texts.length > 0) byItem.set(row.id, texts.map((text) => ({ text })));
    }
    for (const row of ranges.rows) {
      if (row.text) byItem.set(row.id, [...(byItem.get(row.id) ?? []), { text: row.text, at: row.at }]);
    }
    res.json([...byItem].map(([id, bookmarks]) => ({ id, bookmarks })));
  } catch (error) {
    console.error('Error reading the bookmarks:', error);
    res.status(500).json({ error: 'Failed to read the bookmarks' });
  }
});

router.get('/:id', async (req, res) => {
  try {
    const result = await query(
      `SELECT id, type, title, url, content, html_content, author, description, preview_picture, audio_url, transcript, duration, file_size, podcast_id, podcast_show_name, episode_number, published_at, is_starred, is_archived, tags, playback_position, playback_speed, last_played_at, created_at, updated_at, generation_status, generation_progress, generation_error, current_operation, tts_chunks, transcript_words, highlights, content_alignment, karma, agree_votes, disagree_votes, comments, content_source, comment_source, audio_generated_at, content_fetched_at, summary, comment_summary, summary_status, summary_generated_at, summary_error, summary_audio_url, summary_audio_duration, summary_audio_status, summary_audio_error, summary_audio_generated_at, summary_playback_position, heard_at, summary_heard_at, COALESCE(comment_count_total, 0) AS comment_count, view_count::float8 AS view_count, embed_blocked, loudness_lufs, (SELECT COUNT(*)::int FROM content_versions v WHERE v.content_item_id = content_items.id) AS versions_count FROM content_items WHERE id = $1 AND user_id = $2`,
      [req.params.id, req.user!.userId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Content not found' });
    }

    const item = withPlaybackGain(withAudioToken(result.rows[0]), await audioCopyIds());
    // Log podcast episode URLs so we can diagnose CDN/streaming issues in Railway logs
    if (item.type === 'podcast_episode' && item.audio_url) {
      console.log(`[PodcastDebug] id=${item.id} show="${item.podcast_show_name}" url=${item.audio_url}`);
    }
    res.json(item);
  } catch (error) {
    console.error('Error fetching content item:', error);
    res.status(500).json({ error: 'Failed to fetch content item' });
  }
});

// What each generation is called in a token's warnings
const GENERATION_WORDS: Record<string, string> = {
  audio: 'Audio',
  summary: 'Summary',
  summary_audio: 'Summary audio',
  transcript: 'Transcript',
};

// Create new content item
router.post('/', async (req, res) => {
  try {
    // An API token sends only a url, a feed_item_id or a Markdown note, plus existing tags.
    // shapeTokenAdd turns that into the body the app itself would send, refuses what the token
    // may not do (a free url or a note without add_any, an address already in the library), and
    // counts the add against the token's item limits. The rest of this route then runs as for
    // the app.
    const token = req.apiToken;
    let tokenTags: string[] = [];
    let tokenWarnings: string[] = [];
    if (token) {
      const shaped = await shapeTokenAdd(token, req.body);
      if (!shaped.ok) {
        return res.status(shaped.status).json({ error: shaped.error, ...(shaped.extra || {}) });
      }
      req.body = shaped.body;
      tokenTags = shaped.tags;
      tokenWarnings = shaped.warnings;
    }
    // A page the browser button (frontend/src/page-saver.ts) sent: read as it is instead of
    // fetched, and stored under the article's own address when it is an archive.ph copy
    let browserPage: BrowserPage | undefined;
    if (!token && req.body?.type === 'article' && typeof req.body.page_html === 'string' && parseHttpUrl(req.body.url)) {
      browserPage = { url: req.body.url, html: req.body.page_html };
      req.body.url = browserPageAddress(browserPage);
    }
    const {
      type: requestedType,
      title,
      url: rawUrl,
      content,
      author,
      description,
      preview_picture,
      podcast_id,
      podcast_show_name,
      audio_url,
      published_at,
      duration,
      tags,
      comments,
      summary,
      comment_summary,
      feed_item_id,
      progress_id,
    } = req.body;

    // A YouTube address added as an article (the Add tab, a token, the Feed tab) becomes a
    // video item: it is stored with YouTube's details instead of a fetched article, and
    // nothing is generated for it, since every generation step below checks the type. An
    // article that arrives with its content (a Markdown import) stays an article.
    const youtubeId = (requestedType === 'article' || requestedType === 'video') && !content
      ? youtubeVideoId(rawUrl)
      : null;
    if (requestedType === 'video' && !youtubeId) {
      return res.status(400).json({ error: 'Only YouTube video addresses can be added as a video.' });
    }
    const type = youtubeId ? 'video' : requestedType;

    // Rewrite EA Forum links to the bot-friendly mirror (forum.effectivealtruism.org ->
    // forum-bots.effectivealtruism.org). Applies to BOTH the Add tab and RSS "add to library",
    // since both add paths go through this endpoint. Non-EA-Forum links are left untouched.
    // A video is stored under its plain watch address, whichever form was added.
    const url = youtubeId ? youtubeWatchUrl(youtubeId) : normalizeEAForumUrl(rawUrl);

    // A link shared to Wallacast from another app (the Android share menu) is never added a
    // second time: Android can hand the same share over again, for example when the app is
    // reopened from the recent apps or the back button leads to it, which added copies of a
    // video (2026-10-23). The Add tab says it is already there. Typed links still add freely.
    if (!token && req.body?.unless_in_library === true && typeof rawUrl === 'string' && rawUrl) {
      const existing = await existingItemIdForUrl(req.user!.userId, rawUrl);
      if (existing) {
        const replaced = browserPage ? await replaceCutOffText(existing, req.user!.userId, browserPage) : null;
        if (replaced) return res.json({ ...replaced, text_replaced: true });
        return res.status(409).json({ error: 'This is already in your library', id: existing });
      }
    }

    let processedContent = content;
    let htmlContent = null;
    // Set when the fetched story is very short: the page may not have been read fully
    let shortTextChars: number | undefined;
    let audioUrlValue = audio_url || null;
    let finalTitle = title;
    let finalAuthor = author;
    let finalDescription = description;
    let finalDuration = duration || null;
    // An episode added from the Feed tab's cached list arrives with only the start of its
    // description (getCachedFeedItems), so the full text comes from its feed as it reads now
    // (a refresh never reads a cached item again, see freshFeedItemDescription), else from the
    // cache when the feed does not answer in time or no longer lists it. Articles keep the
    // short version, their body is fetched from the page anyway. The join limits the lookup to
    // this user's own feeds.
    const feedItemId = Number(feed_item_id);
    if (type === 'podcast_episode' && feed_item_id != null && Number.isInteger(feedItemId) && feedItemId > 0) {
      const feedItem = await query(
        `SELECT fi.description, fi.guid, p.feed_url FROM feed_items fi JOIN podcasts p ON p.id = fi.feed_id
         WHERE fi.id = $1 AND p.user_id = $2`,
        [feedItemId, req.user!.userId]
      );
      const row = feedItem.rows[0];
      if (row) {
        const fresh = row.guid && row.feed_url ? await freshFeedItemDescription(row.feed_url, row.guid) : null;
        if (fresh || row.description) finalDescription = fresh || row.description;
      }
    }
    // FIX 1: Initialize finalPreviewPicture with the value passed from frontend
    let finalPreviewPicture = preview_picture || null;
    let finalPublishedAt = published_at;
    let karma: number | null = null;
    let agreeVotes: number | null = null;
    let disagreeVotes: number | null = null;
    let extractedComments: any = null;
    let commentSource: string | null = null;
    let commentCountTotal: number = 0;
    let podcastShowName: string | null = null;

    // For text items, store content in html_content too so read-along works (same as articles)
    // Strip <script> and <style> tags to prevent injected CSS from breaking the player UI
    // Also clean up broken Obsidian/saved-webpage artifacts (broken markdown image syntax, relative image paths)
    // Articles that ARRIVE with content (a Markdown import whose frontmatter names a source
    // URL) take the same path: the URL is kept for provenance, nothing is fetched.
    if ((type === 'text' || type === 'article') && processedContent && !htmlContent) {
      const dom = new JSDOM(processedContent);
      const doc = dom.window.document;
      doc.querySelectorAll('script, style').forEach(el => el.remove());

      // Clean up broken Obsidian markdown image artifacts:
      // When Obsidian exports to HTML, markdown image links like ![](url) can get split into:
      //   <p>[</p>  <p><img src="local_cache.jpg"></p>  <p>](https://real-url.com/image.png)</p>
      // Fix: replace relative-path images with the real URL from the ](url) text that follows,
      // and remove the stray [ and ](url) text elements.
      const allElements = Array.from(doc.querySelectorAll('p, div'));
      for (let i = 0; i < allElements.length; i++) {
        const el = allElements[i];
        const text = el.textContent?.trim() || '';

        // Detect ](https://...) pattern, which is the trailing part of a broken markdown image link
        const mdLinkMatch = text.match(/^\]\s*\(\s*(https?:\/\/[^\s)]+)\s*\)$/);
        if (mdLinkMatch) {
          const realUrl = mdLinkMatch[1];

          // Look backward for an <img> element (possibly with a [ before it)
          // The pattern is: <p>[</p> <p><img ...></p> <p>](url)</p>
          // or sometimes: <p><img ...></p> <p>](url)</p>
          let imgEl: Element | null = null;
          let bracketEl: Element | null = null;

          // Check previous sibling for <img>
          const prev = allElements[i - 1];
          if (prev) {
            const prevImg = prev.querySelector('img') || (prev.tagName === 'IMG' ? prev : null);
            if (prevImg) {
              imgEl = prevImg;
              // Check if element before that is just "["
              const prevPrev = allElements[i - 2];
              if (prevPrev && prevPrev.textContent?.trim() === '[') {
                bracketEl = prevPrev;
              }
            } else if (prev.textContent?.trim() === '[') {
              // Maybe img is inside prev's parent or we need to look further
              bracketEl = prev;
            }
          }

          if (imgEl) {
            // Check if the image has a non-http src (local/relative path)
            const src = imgEl.getAttribute('src') || '';
            if (!src.startsWith('http://') && !src.startsWith('https://') && !src.startsWith('data:')) {
              // Replace with the real URL from the markdown link
              imgEl.setAttribute('src', realUrl);
            }
            // Remove the ](url) text element
            el.parentNode?.removeChild(el);
            // Remove the stray [ element if found
            if (bracketEl) {
              bracketEl.parentNode?.removeChild(bracketEl);
            }
          } else {
            // No img found before, just remove the broken markdown text
            el.parentNode?.removeChild(el);
          }
          continue;
        }

        // Remove standalone "[" or "]" text that's part of broken markdown image syntax
        // Only if it's a very short element (just brackets, maybe whitespace)
        if (text === '[' || text === ']') {
          // Check if there's an img nearby (next or previous element)
          const next = allElements[i + 1];
          const prev2 = allElements[i - 1];
          const hasNearbyImg = (next && next.querySelector?.('img')) || (prev2 && prev2.querySelector?.('img'));
          if (hasNearbyImg) {
            el.parentNode?.removeChild(el);
          }
        }
      }

      // Fix remaining images with relative/local paths. Replace src with empty to trigger onerror,
      // or remove them if they can't possibly load
      doc.querySelectorAll('img').forEach(img => {
        const src = img.getAttribute('src') || '';
        if (src && !src.startsWith('http://') && !src.startsWith('https://') && !src.startsWith('data:')) {
          // Relative path, won't work on server, remove the image
          img.parentNode?.removeChild(img);
        }
      });

      // Uploaded/pasted HTML can be a saved email newsletter; flatten its fixed-width
      // table scaffolding just like the URL fetcher does (no-op for normal content).
      flattenEmailTables(doc.body);
      normalizeTweetEmbeds(doc.body);
      // A saved page pasted in can carry Tufte sidenotes too, and without the site's own
      // stylesheet they would render as bare checkboxes with the note spliced into the text.
      normalizeSidenotes(doc.body);

      htmlContent = doc.body.innerHTML;
    }

    // Fetch article content if URL is provided
    if (type === 'article' && url && !content) {
      let articleData;
      // The Add tab sends a progress_id and shows the steps of a slow fetch while it waits
      const progressId = isProgressId(progress_id) ? progress_id : null;
      try {
        articleData = await fetchArticleContent(
          url,
          progressId ? text => setFetchProgress(progressId, req.user!.userId, text) : undefined,
          browserPage
        );
      } catch (fetchError) {
        // Nothing is stored. The Add tab shows the reason, and the archived copy to open.
        console.error('Article fetch failed:', fetchError);
        return res.status(502).json({
          ...fetchFailure(fetchError as Error),
        });
      } finally {
        if (progressId) clearFetchProgress(progressId);
      }
      htmlContent = articleData.cleaned_html;
      processedContent = articleData.content;
      shortTextChars = articleData.short_text_chars;

      if ((!finalTitle || finalTitle === 'Untitled') && articleData.title) {
        finalTitle = articleData.title;
      }

      if (!finalAuthor && (articleData.author || articleData.byline)) {
        finalAuthor = articleData.author || articleData.byline;
      }

      if (!finalDescription && articleData.excerpt) {
        finalDescription = articleData.excerpt;
      }

      // Without a picture from the request, the article's own lead image
      if (!finalPreviewPicture && articleData.lead_image_url) {
        finalPreviewPicture = articleData.lead_image_url;
      }

      if (!finalPublishedAt && articleData.published_date) {
        finalPublishedAt = articleData.published_date;
      }

      if (articleData.karma !== undefined) {
        karma = articleData.karma;
      }
      if (articleData.agree_votes !== undefined) {
        agreeVotes = articleData.agree_votes;
      }
      if (articleData.disagree_votes !== undefined) {
        disagreeVotes = articleData.disagree_votes;
      }

      if (articleData.comments && articleData.comments.length > 0) {
        extractedComments = JSON.stringify(articleData.comments);
      }

      commentSource = articleData.comment_source || null;
      commentCountTotal = articleData.comment_count_total || 0;
    }

    // YouTube's view count and embed status, and when the details were read: now, unless a
    // key exists but the Data API failed (oEmbed's title only), then the refresh job reads
    // them within the hour.
    let viewCount: number | null = null;
    let embedBlocked: string | null = null;
    let videoFetchedAt: Date | null = null;
    if (youtubeId) {
      const key = await youtubeApiKey(req.user!.userId);
      let video;
      try {
        video = await fetchYouTubeMetadata(youtubeId, key);
      } catch (videoError) {
        if (videoError instanceof YouTubeUnavailableError) {
          return res.status(502).json({ error: `Could not add this video. ${videoError.message}` });
        }
        throw videoError;
      }
      if ((!finalTitle || finalTitle === 'Untitled') && video.title) finalTitle = video.title;
      if (!finalAuthor && video.author) finalAuthor = video.author;
      if (!finalDescription && video.description) finalDescription = video.description;
      if (!finalPreviewPicture) finalPreviewPicture = video.preview_picture;
      if (!finalPublishedAt && video.published_at) finalPublishedAt = video.published_at;
      if (!finalDuration && video.duration) finalDuration = video.duration;
      if (video.source === 'data_api') {
        viewCount = video.view_count;
        embedBlocked = video.embed_blocked;
        // YouTube's total, while comments holds its most relevant threads
        commentCountTotal = video.comment_count ?? 0;
        const youtubeComments = await fetchYouTubeComments(youtubeId, key!).catch((err: Error) => {
          console.warn(`[YouTube] ${youtubeId}: comments failed: ${err.message}`);
          return [];
        });
        if (youtubeComments.length > 0) {
          extractedComments = JSON.stringify(youtubeComments);
          commentSource = 'youtube';
        }
      }
      if (video.source === 'data_api' || !key) videoFetchedAt = new Date();
    }

    if (!finalTitle || finalTitle === 'Untitled') {
      finalTitle = type === 'video' ? 'Untitled video' : 'Untitled Article';
    }

    // Comments supplied by the caller (a Markdown import round-tripping an exported
    // "## Comments" section). Only when the fetcher produced none, and only a real array
    // of { username, content } objects; anything else is ignored rather than stored.
    if (!extractedComments && Array.isArray(comments) && comments.length > 0) {
      const valid = comments.every(
        (c: any) => c && typeof c === 'object' && typeof c.username === 'string' && typeof c.content === 'string'
      );
      if (valid) {
        const countAll = (list: any[]): number =>
          list.reduce((n: number, c: any) => n + 1 + (Array.isArray(c.replies) ? countAll(c.replies) : 0), 0);
        extractedComments = JSON.stringify(comments);
        commentCountTotal = countAll(comments);
      }
    }

    // Tags on create (Add tab field or frontmatter import). Same normalization as PATCH;
    // reserved names are silently dropped here rather than failing the whole add.
    const initialTags = normalizeTagList(tags);

    // Summary supplied by the caller (a Markdown import round-tripping the summary code
    // blocks of an export). Stored as a completed summary, so nothing is regenerated.
    const importedSummary = typeof summary === 'string' && summary.trim() ? summary.trim() : null;
    const importedCommentSummary = importedSummary && typeof comment_summary === 'string' && comment_summary.trim()
      ? comment_summary.trim()
      : null;

    // Look up podcast show name if podcast_id is provided (for podcast episodes)
    if (podcast_id) {
      const podcastResult = await query(
        'SELECT title FROM podcasts WHERE id = $1 AND user_id = $2',
        [podcast_id, req.user!.userId]
      );
      if (podcastResult.rows.length > 0) {
        podcastShowName = podcastResult.rows[0].title;
      }
    }
    // An episode added from the preview of a feed the user does not subscribe to has no
    // podcast_id, so the Feed tab sends the show's title itself (VARCHAR(500) column).
    if (!podcastShowName && typeof podcast_show_name === 'string' && podcast_show_name.trim()) {
      podcastShowName = podcast_show_name.trim().slice(0, 500);
    }

    const dbType = type;

    // FIX 3: Use finalPreviewPicture instead of raw preview_picture
    // Set content_fetched_at for articles fetched from a URL, and for videos when their
    // YouTube details were read (the refresh job reads them again after 7 days)
    const contentFetchedAt = (type === 'article' && url) ? new Date() : videoFetchedAt;
    const result = await query(
      `INSERT INTO content_items
       (type, title, url, content, html_content, author, description, preview_picture, audio_url, podcast_id, podcast_show_name, published_at, duration, karma, agree_votes, disagree_votes, comments, comment_source, comment_count_total, content_source, user_id, content_fetched_at, tags, summary, comment_summary, summary_status, summary_generated_at, view_count, embed_blocked)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29)
       RETURNING *`,
      [dbType, finalTitle, url, processedContent, htmlContent, finalAuthor, finalDescription, finalPreviewPicture, audioUrlValue, podcast_id || null, podcastShowName, finalPublishedAt || null, finalDuration, karma, agreeVotes, disagreeVotes, extractedComments, commentSource, commentCountTotal, 'wallacast', req.user!.userId, contentFetchedAt, initialTags, importedSummary, importedCommentSummary, importedSummary ? 'completed' : 'idle', importedSummary ? new Date() : null, viewCount, embedBlocked]
    );

    const createdItem = result.rows[0];

    // An item a token added: the tags it set are logged like any tag it adds later, and what
    // is generated follows the token's own choice (the app's auto-generation settings, or its
    // own), each generation only when its minutes fit the token's limits. tokenReport tells
    // the caller what started and what was skipped, and why. A skipped summary or summary audio
    // is also marked on the item (status 'skipped', the reason in summary_error or
    // summary_audio_error), so the card and the index show it.
    if (token && tokenTags.length > 0) {
      await logChanges(token, tokenTags.map((tag) => ({ itemId: createdItem.id, kind: 'tag_add' as const, tag })));
    }
    const tokenGen = token ? await resolveGeneration(token.userId, token.generation) : null;
    const tokenReport: { started: string[]; skipped: Array<{ what: string; reason: string }> } = { started: [], skipped: [] };
    // What the card says for a skip: the reason with the token's name
    const skipReasons: Partial<Record<'audio' | 'summary' | 'summary_audio' | 'transcript', string>> = {};
    const fitsTokenBudget = async (what: 'audio' | 'summary' | 'summary_audio' | 'transcript', minutes: number): Promise<boolean> => {
      if (!token) return true;
      const r = await reserveMinutes(token, minutes, what, createdItem.id);
      if (r.ok) {
        tokenReport.started.push(what);
        return true;
      }
      tokenReport.skipped.push({ what, reason: r.message });
      skipReasons[what] = r.message.replace(/^This token/, `Token "${token.name}"`);
      return false;
    };
    const itemChars = token ? plainTextChars(processedContent || htmlContent) + commentChars(extractedComments) : 0;

    // A token's summary of a podcast episode or video starts once its transcript is made
    // (summarizeAfterTranscript), but its minutes count now, and a skip is marked on the item
    // like an article's. Without a token the user's setting decides when the transcript is done.
    const tokenSummaryAfterTranscript = async (durationSeconds: unknown): Promise<{ summary: boolean; generateAudio?: boolean } | undefined> => {
      if (!tokenGen) return undefined;
      if (!tokenGen.summary_on_transcript) return { summary: false };
      if (!(await fitsTokenBudget('summary', episodeSummaryMinutes(durationSeconds)))) {
        if (tokenGen.summary_audio) {
          tokenReport.skipped.push({ what: 'summary_audio', reason: 'Skipped because the summary was skipped' });
        }
        await query(
          `UPDATE content_items SET summary_status = 'skipped', summary_error = $2 WHERE id = $1`,
          [createdItem.id, skipReasons.summary ?? 'Skipped']
        );
        return { summary: false };
      }
      const generateAudio = tokenGen.summary_audio && (await fitsTokenBudget('summary_audio', SUMMARY_AUDIO_MINUTES));
      if (skipReasons.summary_audio) {
        await query(
          `UPDATE content_items SET summary_audio_status = 'skipped', summary_audio_error = $2 WHERE id = $1`,
          [createdItem.id, skipReasons.summary_audio]
        );
      }
      return { summary: true, generateAudio };
    };

    // Auto-generate audio for articles
    if ((type === 'article' || type === 'text') && !audioUrlValue && (processedContent || htmlContent)) {
      const shouldAutoGenerate = tokenGen
        ? tokenGen.audio
        : (await getUserSetting(req.user!.userId, 'auto_generate_audio_for_articles')) === 'true';

      if (shouldAutoGenerate) {
        // The comment cutoff and the length cap. The cap belongs to the app's setting, so a
        // token with its own audio switch skips it.
        const skipReason = await autoAudioSkipReason(createdItem, !token || token.generation.follow);

        if (skipReason) {
          console.log(`Skipping auto-generation for ${createdItem.id}: ${skipReason}`);
          if (token) tokenReport.skipped.push({ what: 'audio', reason: skipReason });
        } else if (!(await fitsTokenBudget('audio', token ? (await audioEstimate(createdItem, false)).audio_minutes : 0))) {
          console.log(`Skipping auto-generation for ${createdItem.id}: over the token's minute limit`);
        } else {
        console.log(`Auto-generating audio for ${type} ${createdItem.id}`);

        await query(
          'UPDATE content_items SET generation_status = $1, generation_progress = $2, current_operation = $3 WHERE id = $4',
          ['starting', 0, 'initialization', createdItem.id]
        );

        generateAudioForContent(createdItem.id)
          .then(() => {
            console.log(`Audio generation pipeline started for ${createdItem.id}`);
            // Note: Final status will be set by transcription/alignment handler
          })
          .catch(async (error) => {
            console.error('Auto audio generation error:', error);
            await query(
              'UPDATE content_items SET generation_status = $1, generation_error = $2, generation_progress = $3, current_operation = NULL WHERE id = $4',
              ['failed', error.message || 'Failed to generate audio', 0, createdItem.id]
            );
          });
        }
      }
    }

    // Auto-generate summary for articles/texts (independent of audio, both can run at once).
    // No comment cutoff here (unlike audio): summaries are cheap and the user asked for none.
    // Skipped when the item arrived with its summary (Markdown import).
    if ((type === 'article' || type === 'text') && (processedContent || htmlContent) && !importedSummary) {
      const autoGenerateSummary = tokenGen
        ? tokenGen.summary
        : (await getUserSetting(req.user!.userId, 'auto_generate_summary')) === 'true';
      const summaryFits = autoGenerateSummary && (await fitsTokenBudget('summary', summaryMinutes(itemChars)));
      if (autoGenerateSummary && !summaryFits) {
        // The summary audio would have narrated the summary, so it is skipped with it
        if (tokenGen?.summary_audio) {
          tokenReport.skipped.push({ what: 'summary_audio', reason: 'Skipped because the summary was skipped' });
        }
        await query(
          `UPDATE content_items SET summary_status = 'skipped', summary_error = $2 WHERE id = $1`,
          [createdItem.id, skipReasons.summary ?? 'Skipped']
        );
      }
      if (summaryFits) {
        // For a token, summary audio is decided here rather than by the summarizer reading the
        // setting, so its minutes count against the token too.
        const summaryOptions = tokenGen
          ? { generateAudio: tokenGen.summary_audio && (await fitsTokenBudget('summary_audio', SUMMARY_AUDIO_MINUTES)) }
          : {};
        if (skipReasons.summary_audio) {
          await query(
            `UPDATE content_items SET summary_audio_status = 'skipped', summary_audio_error = $2 WHERE id = $1`,
            [createdItem.id, skipReasons.summary_audio]
          );
        }
        console.log(`Auto-generating summary for ${type} ${createdItem.id}`);
        await query(
          'UPDATE content_items SET summary_status = $1 WHERE id = $2',
          ['generating', createdItem.id]
        );
        generateSummaryForContent(createdItem.id, summaryOptions)
          .then(() => console.log(`Summary generation finished for ${createdItem.id}`))
          .catch(async (error) => {
            console.error('Auto summary generation error:', error);
            await query(
              'UPDATE content_items SET summary_status = $1 WHERE id = $2',
              ['failed', createdItem.id]
            ).catch(() => { /* swallow */ });
          });
      }
    }

    // Auto-generate a transcript for YouTube videos, like podcast episodes below, with its own
    // setting (auto_transcribe_videos, on unless unticked). Gemini writes it from the video's
    // address, so it only runs with a Gemini key.
    if (type === 'video' && url) {
      const autoTranscribe = tokenGen ? null : await getUserSetting(req.user!.userId, 'auto_transcribe_videos');
      const wantsTranscript = tokenGen ? tokenGen.transcribe_video : autoTranscribe === null || autoTranscribe === 'true';
      const hasGeminiKey = !!(await getUserSetting(req.user!.userId, 'gemini_api_key'));
      if (wantsTranscript && hasGeminiKey && (await fitsTokenBudget('transcript', episodeMinutes(createdItem.duration)))) {
        console.log(`Auto-generating transcript for video ${createdItem.id}`);
        const summaryDecision = await tokenSummaryAfterTranscript(createdItem.duration);
        await query(
          'UPDATE content_items SET generation_status = $1, generation_progress = $2, current_operation = $3 WHERE id = $4',
          ['generating_transcript', 0, 'transcript', createdItem.id]
        );
        transcribeYouTubeVideo(req.user!.userId, url, createdItem.duration ? Number(createdItem.duration) : null)
          .then(async (result) => {
            await query(
              'UPDATE content_items SET transcript = $1, transcript_words = $2, generation_status = $3, generation_progress = $4, current_operation = NULL, updated_at = CURRENT_TIMESTAMP, wallabag_needs_push = TRUE WHERE id = $5',
              [result.text, JSON.stringify(result.words), 'completed', 100, createdItem.id]
            );
            void summarizeAfterTranscript(createdItem.id, req.user!.userId, summaryDecision);
          })
          .catch(async (error) => {
            console.error('Auto video transcript error:', error);
            await query(
              "UPDATE content_items SET generation_status = $1, generation_error = $2, generation_progress = $3, current_operation = 'failed_transcript' WHERE id = $4",
              ['failed', error.message || 'Failed to generate the video transcript', 0, createdItem.id]
            );
          });
      }
    }

    // Auto-generate transcript for podcast episodes (auto_transcribe_podcasts, on unless unticked)
    let episodeTranscribing = false;
    if (type === 'podcast_episode' && audioUrlValue && !createdItem.transcript) {
      const autoTranscribe = tokenGen ? null : await getUserSetting(req.user!.userId, 'auto_transcribe_podcasts');
      const shouldAutoTranscribe = tokenGen ? tokenGen.transcribe : autoTranscribe === null || autoTranscribe === 'true';

      if (shouldAutoTranscribe && (await fitsTokenBudget('transcript', episodeMinutes(createdItem.duration)))) {
        console.log(`Auto-generating transcript for podcast episode ${createdItem.id}`);
        const summaryDecision = await tokenSummaryAfterTranscript(createdItem.duration);

        await query(
          'UPDATE content_items SET generation_status = $1, generation_progress = $2, current_operation = $3 WHERE id = $4',
          ['generating_transcript', 0, 'transcript', createdItem.id]
        );

        episodeTranscribing = true;
        transcribeWithTimestamps(audioUrlValue, req.user!.userId,
          { id: createdItem.id, cacheHost: shouldCachePodcastHost(audioUrlValue) })
          .then(async (result) => {
            await query(
              'UPDATE content_items SET transcript = $1, transcript_words = $2, generation_status = $3, generation_progress = $4, current_operation = NULL, updated_at = CURRENT_TIMESTAMP, wallabag_needs_push = TRUE WHERE id = $5',
              [result.text, JSON.stringify(result.words), 'completed', 100, createdItem.id]
            );
            void summarizeAfterTranscript(createdItem.id, req.user!.userId, summaryDecision);
          })
          .catch(async (error) => {
            console.error('Auto transcription error:', error);
            await query(
              'UPDATE content_items SET generation_status = $1, generation_error = $2, generation_progress = $3, current_operation = NULL WHERE id = $4',
              ['failed', error.message || 'Failed to transcribe', 0, createdItem.id]
            );
          });
      }
    }
    // An episode without a transcript on the way is downloaded once to measure its loudness
    // (the transcript measures its own download). In the background, the add answers at once.
    if (type === 'podcast_episode' && audioUrlValue && !episodeTranscribing) {
      void measureEpisodeLoudness(createdItem.id, audioUrlValue);
    }

    if (token) {
      // A token gets the item's id and identity, not its whole body: the Markdown endpoints
      // serve the content, and an LLM caller should not receive the stored HTML.
      console.log(`[ApiToken] token ${token.id} added item ${createdItem.id}: started=${tokenReport.started.join(',') || 'none'} skipped=${tokenReport.skipped.map((s) => s.what).join(',') || 'none'}`);
      return res.status(201).json({
        id: createdItem.id,
        type: createdItem.type,
        title: createdItem.title,
        url: createdItem.url,
        audio_url: createdItem.type === 'podcast_episode' ? createdItem.audio_url : null,
        author: createdItem.author,
        published_at: createdItem.published_at,
        tags: createdItem.tags,
        comment_count: createdItem.comment_count_total || 0,
        generation: tokenReport,
        // One plain sentence per thing left out (a note's tag or source, a generation over a
        // limit), so a caller that reads nothing else still sees it
        warnings: [
          ...tokenWarnings,
          ...tokenReport.skipped.map((s) => `${GENERATION_WORDS[s.what] ?? s.what} skipped: ${s.reason}`),
          ...(shortTextChars !== undefined
            ? [`Only ${shortTextChars} characters of article text were found, so the page may not have been read fully. Check the item before relying on it.`]
            : []),
        ],
      });
    }
    res.status(201).json(createdItem);
  } catch (error) {
    console.error('Error creating content item:', error);
    res.status(500).json({ error: 'Failed to create content item' });
  }
});

// Update content item
/**
 * A token's own generation request (the generate permissions): its minutes and one generation
 * count against the token's limits (reserveMinutes). Answers false after sending a 429 when a
 * limit is reached. Always true for the app itself.
 */
async function tokenMayGenerate(
  req: express.Request,
  res: express.Response,
  what: 'audio' | 'summary' | 'summary_audio' | 'transcript',
  minutes: number,
  itemId: number
): Promise<boolean> {
  const token = req.apiToken;
  if (!token) return true;
  const r = await reserveMinutes(token, minutes, what, itemId);
  if (r.ok) return true;
  res.status(429).json({ error: r.message, limit: r.limit, max: r.max, used: r.used });
  return false;
}

/** An item's text length for a token's minutes: its body plus its comments. */
async function itemTextChars(id: number, userId: number, withComments = true): Promise<number> {
  const r = await query('SELECT content, comments FROM content_items WHERE id = $1 AND user_id = $2', [id, userId]);
  const row = r.rows[0];
  return row ? plainTextChars(row.content) + (withComments ? commentChars(row.comments) : 0) : 0;
}

/** The share of a part's length that must really be heard before it counts as heard. */
function heardShare(variant: 'audio' | 'summary', duration: number): number {
  if (variant === 'summary') return 0.75;
  return duration <= 600 ? 0.5 : 0.25;
}

// The heard check. The player reports the seconds of normal playback since its last report
// (a jump never counts) and `ended` when the part played to its end, by the same rule that
// resets its position to 0 (within 30 s of the end or past 99%). The part counts as heard when
// its listening then reaches heardShare of its length. Only the app reports: tokens cannot
// reach this route (TOKEN_ROUTES), and the read-only demo is refused by requireAuth.
router.post('/:id/listened', async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid id' });
    const variant: 'audio' | 'summary' = req.body?.variant === 'summary' ? 'summary' : 'audio';
    const seconds = Math.max(0, Math.min(3600, Math.round(Number(req.body?.seconds) || 0)));
    const ended = req.body?.ended === true;
    const listenedCol = variant === 'summary' ? 'summary_listened_seconds' : 'listened_seconds';
    const heardCol = variant === 'summary' ? 'summary_heard_at' : 'heard_at';
    const durationCol = variant === 'summary' ? 'summary_audio_duration' : 'duration';
    const result = await query(
      `UPDATE content_items SET ${listenedCol} = ${listenedCol} + $3 WHERE id = $1 AND user_id = $2
       RETURNING ${listenedCol} AS listened, ${durationCol} AS duration, ${heardCol} AS heard_at`,
      [id, req.user!.userId, seconds]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Content not found' });
    const row = result.rows[0];
    let heardAt = row.heard_at;
    if (ended) {
      // The stored length, else the player's (an item whose length was never saved)
      const duration = Number(row.duration) || Math.max(0, Number(req.body?.duration) || 0);
      const needed = duration * heardShare(variant, duration);
      if (duration > 0 && row.listened >= needed) {
        const heard = await query(
          `UPDATE content_items SET ${heardCol} = NOW() WHERE id = $1 AND user_id = $2 RETURNING ${heardCol} AS heard_at`,
          [id, req.user!.userId]
        );
        heardAt = heard.rows[0]?.heard_at ?? heardAt;
        console.log(`[Heard] item ${id} ${variant} heard: ${row.listened} s listened of ${Math.round(duration)} s`);
      } else {
        console.log(`[Heard] item ${id} ${variant} ended, not heard: ${row.listened} s listened, ${Math.round(needed)} s needed`);
      }
    }
    res.json({ variant, listened_seconds: row.listened, heard_at: heardAt });
  } catch (error) {
    console.error('Error saving listening:', error);
    res.status(500).json({ error: 'Failed to save listening' });
  }
});

router.patch('/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const updates = req.body;

    const allowedFields = [
      'is_starred',
      'is_archived',
      'playback_position',
      'summary_playback_position',
      'playback_speed',
      'last_played_at',
      'title',
      'author',
      'published_at',
      'description',
      'duration',
    ];

    // Tags: the picker sends the FULL list (replace semantics, same as Wallabag's PATCH).
    // Normalized like Wallabag (lowercase, trimmed, no commas); reserved names are refused.
    // Counted as a content change below, so updated_at and wallabag_needs_push get set.
    if (updates.tags !== undefined) {
      if (!Array.isArray(updates.tags) || !updates.tags.every((t: unknown) => typeof t === 'string')) {
        return res.status(400).json({ error: 'tags must be an array of strings' });
      }
      const reserved = findReservedTags(updates.tags);
      if (reserved.length > 0) {
        return res.status(400).json({
          error: `Reserved tag(s): ${reserved.join(', ')}. Type tags are set automatically and nosync is managed in Wallabag.`,
        });
      }
      updates.tags = normalizeTagList(updates.tags);
      allowedFields.push('tags');
    }

    // Manual Markdown/HTML edit of an article/text body. The frontend converts Markdown ->
    // HTML and sends { is_edit: true, html_content, content }. We snapshot the current body
    // first (so the edit is undoable), sanitize, and treat the edit like a fresh fetch
    // (content_fetched_at = now). Audio + read-along are left untouched-but-outdated. The
    // provenance then shows the content is newer than the narration (regenerate to re-sync).
    if (updates.is_edit === true) {
      const cur = await query(
        'SELECT type, title, author, published_at, html_content, content, comments FROM content_items WHERE id = $1 AND user_id = $2',
        [id, req.user!.userId]
      );
      if (cur.rows.length > 0 && (cur.rows[0].type === 'article' || cur.rows[0].type === 'text')) {
        await snapshotContentVersion(id, req.user!.userId, cur.rows[0], 'edit').catch((err) =>
          console.error('Failed to snapshot version before edit:', err)
        );
        if (typeof updates.html_content === 'string') {
          updates.html_content = sanitizeEditedHtml(updates.html_content);
        }
        updates.content_fetched_at = new Date();
        updates.content_source = 'wallacast';
        allowedFields.push('html_content', 'content', 'content_fetched_at', 'content_source');
      }
      delete updates.is_edit;
    }

    if (updates.audio_data === null && updates.audio_url === null) {
      const contentResult = await query(
        'SELECT type FROM content_items WHERE id = $1 AND user_id = $2',
        [id, req.user!.userId]
      );

      if (contentResult.rows.length > 0) {
        const { type } = contentResult.rows[0];
        if (type === 'article' || type === 'text') {
          console.log(`Manually removing audio for ${type} ${id}`);
          updates.duration = null;
          updates.file_size = null;
          updates.content_alignment = null;
          updates.transcript = null;
          updates.transcript_words = null;
          updates.tts_chunks = null;
          // Match the bulk remove_audio field list: reset to idle and clear any prior
          // failure, otherwise a previously-failed item keeps its red error box after removal.
          updates.generation_status = 'idle';
          updates.generation_progress = 0;
          updates.generation_error = null;
          updates.current_operation = null;
          allowedFields.push('audio_data', 'audio_url', 'duration', 'file_size', 'content_alignment', 'transcript', 'transcript_words', 'tts_chunks', 'generation_status', 'generation_progress', 'generation_error', 'current_operation');
          await deleteAudioFile(id); // audio now lives on disk, delete the file too
        }
      }
    }

    // Remove summary (mirrors audio removal): frontend sends { summary: null } to clear it.
    // Summary audio narrates the summary, so it is removed along with it. Ownership is
    // checked BEFORE the file unlink: the main UPDATE below is user-scoped, but a file
    // deletion issued here would otherwise fire even for someone else's item id.
    if (updates.summary === null) {
      const owned = await query(
        'SELECT id FROM content_items WHERE id = $1 AND user_id = $2',
        [id, req.user!.userId]
      );
      if (owned.rows.length > 0) {
        updates.comment_summary = null;
        updates.summary_status = 'idle';
        updates.summary_generated_at = null;
        updates.summary_error = null;
        updates.summary_audio_url = null;
        updates.summary_audio_duration = null;
        updates.summary_audio_status = 'idle';
        updates.summary_audio_error = null;
        updates.summary_audio_generated_at = null;
        updates.summary_playback_position = 0;
        allowedFields.push('summary', 'comment_summary', 'summary_status', 'summary_generated_at', 'summary_error',
          'summary_audio_url', 'summary_audio_duration', 'summary_audio_status', 'summary_audio_error', 'summary_audio_generated_at');
        await deleteAudioFile(summaryAudioKey(id));
      }
    }

    // Dismiss a failed-generation / failed-summary error from the UI: reset the failed status
    // to idle and clear the stored message so the red error box on the card goes away.
    if (updates.dismiss_generation_error === true) {
      updates.generation_status = 'idle';
      updates.generation_error = null;
      updates.current_operation = null;
      updates.generation_progress = 0;
      allowedFields.push('generation_status', 'generation_error', 'current_operation', 'generation_progress');
      delete updates.dismiss_generation_error;
    }
    if (updates.dismiss_summary_error === true) {
      updates.summary_status = 'idle';
      updates.summary_error = null;
      allowedFields.push('summary_status', 'summary_error');
      delete updates.dismiss_summary_error;
    }
    if (updates.dismiss_summary_audio_error === true) {
      updates.summary_audio_status = 'idle';
      updates.summary_audio_error = null;
      allowedFields.push('summary_audio_status', 'summary_audio_error');
      delete updates.dismiss_summary_audio_error;
    }

    // Set in the regenerate_transcript branch, STARTED only after the route's main
    // UPDATE commits. Starting it inline raced that update: an instant failure (e.g.
    // the audio download 403) wrote generation_status='failed', which the main UPDATE
    // then overwrote back to 'generating_transcript', leaving the item stuck
    // "generating" forever with the error invisible.
    let deferredTranscriptRegen: (() => Promise<void>) | null = null;

    if (updates.regenerate_transcript === true) {
      const contentResult = await query(
        'SELECT type, url, duration, audio_url, title, author, published_at, comments FROM content_items WHERE id = $1 AND user_id = $2',
        [id, req.user!.userId]
      );

      if (contentResult.rows.length === 0) {
        return res.status(404).json({ error: 'Content not found' });
      }

      // A video has no audio file: Gemini writes its transcript from the YouTube address
      // (services/video-transcript.ts). Same statuses as a podcast transcript.
      if (contentResult.rows[0].type === 'video') {
        const { url, duration } = contentResult.rows[0];
        console.log(`Generating transcript for video ${id}`);
        deferredTranscriptRegen = async () => {
          try {
            await query(
              'UPDATE content_items SET generation_status = $1, generation_progress = $2, current_operation = $3 WHERE id = $4',
              ['generating_transcript', 0, 'transcript', id]
            );
            const result = await transcribeYouTubeVideo(req.user!.userId, url, duration ? Number(duration) : null);
            await query(
              'UPDATE content_items SET transcript = $1, transcript_words = $2, generation_status = $3, generation_progress = $4, generation_error = NULL, current_operation = NULL, updated_at = CURRENT_TIMESTAMP, wallabag_needs_push = TRUE WHERE id = $5',
              [result.text, JSON.stringify(result.words), 'completed', 100, id]
            );
            console.log(`Video transcript ready for ${id}: ${result.words.length} words`);
            void summarizeAfterTranscript(Number(id), req.user!.userId);
          } catch (error) {
            console.error('Video transcript error:', error);
            await query(
              "UPDATE content_items SET generation_status = $1, generation_error = $2, generation_progress = $3, current_operation = 'failed_transcript' WHERE id = $4",
              ['failed', (error as Error).message || 'Failed to generate the video transcript', 0, id]
            );
          }
        };
        updates.generation_status = 'generating_transcript';
        updates.generation_progress = 0;
        allowedFields.push('generation_status', 'generation_progress');
        delete updates.regenerate_transcript;
      } else {
        const { type, audio_url, title, author, published_at, comments } = contentResult.rows[0];

        // No audio means nothing to transcribe. Answer with a real reason: this used to
        // fall through to the generic "No valid fields to update" 400 with no log line,
        // so pressing the menu item looked like it did nothing at all.
        if (!audio_url) {
          console.log(`Transcript regeneration refused for ${type} ${id}: no audio`);
          return res.status(400).json({
            code: 'no_audio',
            error: type === 'podcast_episode'
              ? 'This episode has no audio URL, so there is nothing to transcribe.'
              : 'This item has no audio yet. Generate audio first, then the transcript. (Archiving removes the audio of items that are not starred.)',
          });
        }

        {
          console.log(`Regenerating transcript for ${type} ${id}`);

          deferredTranscriptRegen = async () => {
            try {
              await query(
                'UPDATE content_items SET generation_status = $1, generation_progress = $2, current_operation = $3 WHERE id = $4',
                ['generating_transcript', 0, 'transcript', id]
              );

              // CHANGED: Removed .slice(0, 1000) here; the service handles the slicing logic centrally.
              // Article/text audio requires the per-item HMAC token since the audio-privacy
              // pass; without it our own internal download gets a 403 Forbidden (this broke
              // "Regenerate transcript" for articles; podcast URLs are external and tokenless).
              const downloadUrl = (type === 'article' || type === 'text')
                ? `${audio_url}${audio_url.includes('?') ? '&' : '?'}t=${audioToken(Number(id))}`
                : audio_url;
              // Audio in a Google voice has the language of its text (services/narration-language.ts)
              const textRow = type === 'podcast_episode' ? null : await query('SELECT coalesce(html_content, content) AS text FROM content_items WHERE id = $1', [id]);
              const language = await spokenLanguageFor(req.user!.userId, textRow?.rows[0]?.text || '');
              const result = await transcribeWithTimestamps(downloadUrl, req.user!.userId,
                type === 'podcast_episode' ? { id: Number(id), cacheHost: shouldCachePodcastHost(audio_url) } : undefined,
                language === 'en' ? undefined : language);

              // Decide up front whether LLM alignment will run (articles/texts that have a body).
              // The frontend stops polling the instant generation_status turns terminal, so we must
              // NOT report 'completed' here when alignment still has to run. Otherwise it refreshes
              // while content_alignment is stale and shows the old read-along. Keep the status
              // non-terminal ('generating_transcript' + 'aligning_content') until alignment ends.
              const htmlRow = await query('SELECT html_content FROM content_items WHERE id = $1', [id]);
              const hasHtmlContent = htmlRow.rows.length > 0 && !!htmlRow.rows[0].html_content;
              const willAlign = (type === 'article' || type === 'text') && (hasHtmlContent || type === 'text');

              await query(
                'UPDATE content_items SET transcript = $1, transcript_words = $2, generation_status = $3, generation_progress = $4, current_operation = $5, updated_at = CURRENT_TIMESTAMP, wallabag_needs_push = TRUE WHERE id = $6',
                [
                  result.text,
                  JSON.stringify(result.words),
                  willAlign ? 'generating_transcript' : 'completed',
                  willAlign ? 97 : 100,
                  willAlign ? 'aligning_content' : null,
                  id,
                ]
              );

              // Run LLM alignment for articles and text items (not podcasts). The status set
              // above stays non-terminal until this block writes the final 'completed'.
              if (willAlign) {
                console.log(`[LLM-Align] Running alignment for ${type} ${id}...`);
                try {
                  const alignment = await generateLLMAlignment(
                    parseInt(id),
                    req.user!.userId,
                    result.words
                  );
                  await query(
                    'UPDATE content_items SET content_alignment = $1, generation_status = $2, generation_progress = $3, current_operation = NULL WHERE id = $4',
                    [JSON.stringify(alignment), 'completed', 100, id]
                  );
                  console.log(`[LLM-Align] Complete: ${alignment.elements.length} elements timestamped`);
                } catch (alignError) {
                  console.error('[LLM-Align] Failed:', alignError);
                  // Surface it (card error + Retry) instead of silently completing
                  // without read-along; a missing key would otherwise be invisible.
                  const alignMsg = ((alignError as Error)?.message || String(alignError)).slice(0, 300);
                  await query(
                    "UPDATE content_items SET generation_status = 'failed', generation_error = $1, generation_progress = 100, current_operation = 'failed_transcript' WHERE id = $2",
                    [`Transcript is ready, but read-along alignment failed: ${alignMsg}`, id]
                  );
                }
              }

              console.log(`Transcript regenerated successfully for ${type} ${id}`);
              if (type === 'podcast_episode') void summarizeAfterTranscript(Number(id), req.user!.userId);
            } catch (error) {
              console.error('Transcript regeneration error:', error);
              await query(
                // Mark the failed step so the card's Retry re-runs transcript regen (not audio gen)
                "UPDATE content_items SET generation_status = $1, generation_error = $2, generation_progress = $3, current_operation = 'failed_transcript' WHERE id = $4",
                ['failed', (error as Error).message || 'Failed to regenerate transcript', 0, id]
              );
            }
          };

          updates.generation_status = 'generating_transcript';
          updates.generation_progress = 0;
          allowedFields.push('generation_status', 'generation_progress');
          delete updates.regenerate_transcript;
        }
      }
    }

    // Archiving keeps the generated audio and a podcast's cached copy for 7 days
    // (services/archive.ts removes them later), so an episode archived while it plays goes on
    // from the same bytes.

    if (updates.is_archived === false) {
      const contentResult = await query(
        'SELECT user_id, url, content, audio_url, type, html_content, image_alt_text_data, comments, comment_source, comment_count_total FROM content_items WHERE id = $1 AND user_id = $2',
        [id, req.user!.userId]
      );

      if (contentResult.rows.length > 0) {
        const { audio_url, type, html_content } = contentResult.rows[0];

        if (!audio_url && (type === 'article' || type === 'text') && html_content) {
          // Only auto-generate if user has the setting enabled
          const autoGenerateAudio = await getUserSetting(req.user!.userId, 'auto_generate_audio_for_articles');
          const skipReason = autoGenerateAudio === 'true' ? await autoAudioSkipReason(contentResult.rows[0]) : null;
          const shouldAutoGenerate = autoGenerateAudio === 'true' && !skipReason;
          if (skipReason) console.log(`Un-archiving article ${id}: skipping audio regeneration (${skipReason})`);

          if (shouldAutoGenerate) {
            console.log(`Un-archiving article ${id}: triggering audio regeneration`);

            generateAudioForContent(parseInt(id))
              .then(() => {
                console.log(`Audio generation pipeline started for ${id}`);
                // Note: Final status will be set by transcription/alignment handler
              })
              .catch(async (error) => {
                console.error('Auto audio generation error on un-archive:', error);
                await query(
                  'UPDATE content_items SET generation_status = $1, generation_error = $2, generation_progress = $3, current_operation = NULL WHERE id = $4',
                  ['failed', error.message || 'Failed to regenerate audio', 0, id]
                );
              });

            updates.generation_status = 'starting';
            updates.generation_progress = 0;
            allowedFields.push('generation_status', 'generation_progress');
          } else if (!skipReason) {
            console.log(`Un-archiving article ${id}: skipping audio regeneration (auto_generate_audio_for_articles is off)`);
          }
        }
      }
    }

    const setClause = [];
    const values = [];
    let paramCount = 1;

    const playbackOnlyFields = ['playback_position', 'summary_playback_position', 'playback_speed', 'last_played_at'];
    const updatingContentFields = Object.keys(updates).some(
      key => allowedFields.includes(key) && !playbackOnlyFields.includes(key)
    );

    for (const [key, value] of Object.entries(updates)) {
      if (allowedFields.includes(key)) {
        setClause.push(`${key} = $${paramCount}`);
        values.push(value);
        paramCount++;
      }
    }

    if (setClause.length === 0) {
      return res.status(400).json({ error: 'No valid fields to update' });
    }

    if (updatingContentFields) {
      setClause.push(`updated_at = CURRENT_TIMESTAMP`);
      // Any non-playback change (star, archive, title, edit) must be re-pushed to Wallabag.
      // We flag it explicitly instead of relying on an updated_at vs wallabag_updated_at
      // comparison, which is unreliable because those two columns are on different clocks.
      setClause.push(`wallabag_needs_push = TRUE`);
    }

    values.push(id);
    paramCount++;
    values.push(req.user!.userId);

    // CRITICAL FIX: Never use RETURNING *. It includes audio_data (BYTEA, 10-50MB),
    // which was being sent in every response, causing ~7GB/hour of data transfer
    // during playback (saves every 10s). For playback-only updates, return minimal data.
    // For content updates, return the same columns as the list endpoint (has_word_timings, not
    // the word timings themselves).
    const returningClause = updatingContentFields
      ? 'RETURNING id, type, title, url, content, author, description, preview_picture, audio_url, duration, file_size, podcast_id, episode_number, published_at, is_starred, is_archived, tags, playback_position, playback_speed, last_played_at, created_at, updated_at, generation_status, generation_progress, generation_error, current_operation, tts_chunks, (transcript_words IS NOT NULL) AS has_word_timings, karma, agree_votes, disagree_votes, summary_status, summary_generated_at, summary_error, summary_audio_url, summary_audio_duration, summary_audio_status, summary_audio_error, summary_audio_generated_at, summary_playback_position, heard_at, summary_heard_at, view_count::float8 AS view_count, embed_blocked, loudness_lufs'
      : 'RETURNING id, playback_position, summary_playback_position, playback_speed, last_played_at';

    const sql = `UPDATE content_items SET ${setClause.join(', ')} WHERE id = $${paramCount - 1} AND user_id = $${paramCount} ${returningClause}`;
    const result = await query(sql, values);

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Content not found' });
    }

    // Only now, with the main UPDATE committed, may the transcript job start (see above).
    if (deferredTranscriptRegen) {
      deferredTranscriptRegen().catch(err => console.error('Transcript regeneration crashed:', err));
    }

    res.json(withPlaybackGain(withAudioToken(result.rows[0]), await audioCopyIds()));
  } catch (error) {
    console.error('Error updating content item:', error);
    res.status(500).json({ error: 'Failed to update content item' });
  }
});

// Delete content item
router.delete('/:id', async (req, res) => {
  try {
    const itemResult = await query(
      'SELECT wallabag_id FROM content_items WHERE id = $1 AND user_id = $2',
      [req.params.id, req.user!.userId]
    );

    if (itemResult.rows.length === 0) {
      return res.status(404).json({ error: 'Content not found' });
    }

    const wallabagId = itemResult.rows[0].wallabag_id;

    if (wallabagId) {
      const { deleteFromWallabag } = await import('../services/wallabag-sync.js');
      deleteFromWallabag(req.user!.userId, wallabagId).catch(err => {
        console.error(`[Wallabag] Failed to delete from Wallabag (ID: ${wallabagId}):`, err);
      });
    }

    await query(
      'DELETE FROM content_items WHERE id = $1 AND user_id = $2 RETURNING id',
      [req.params.id, req.user!.userId]
    );

    await deleteAudioFile(req.params.id); // remove the on-disk audio file, if any
    await deleteAudioFile(summaryAudioKey(req.params.id)); // and the summary audio file

    res.json({ message: 'Content deleted successfully' });
  } catch (error) {
    console.error('Error deleting content item:', error);
    res.status(500).json({ error: 'Failed to delete content item' });
  }
});

// Download original (raw) HTML from source URL. No cleaning, for debugging
// Export all fields for a content item as a zip file (except audio_data which is too large)
router.get('/:id/export', async (req, res) => {
  try {
    const { id } = req.params;

    const result = await query(
      `SELECT id, type, title, url, content, html_content, author, description, preview_picture,
              audio_url, transcript, duration, file_size, podcast_id, podcast_show_name,
              episode_number, published_at, is_starred, is_archived, tags,
              wallabag_id, wallabag_updated_at, playback_position, playback_speed, last_played_at,
              generation_status, generation_progress, generation_error, current_operation,
              tts_chunks, transcript_words, content_alignment,
              karma, agree_votes, disagree_votes, comments, comment_source,
              COALESCE(comment_count_total, 0) AS comment_count, view_count::float8 AS view_count, embed_blocked,
              content_source, content_fetched_at, audio_generated_at,
              images_processed, image_alt_text_data,
              summary, comment_summary, summary_status, summary_generated_at, summary_error,
              summary_audio_url, summary_audio_duration, summary_audio_status, summary_audio_error,
              summary_audio_generated_at, summary_playback_position,
              created_at, updated_at, user_id
       FROM content_items WHERE id = $1 AND user_id = $2`,
      [id, req.user!.userId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Content not found' });
    }

    const data = result.rows[0];
    const safeName = (data.title || 'content').replace(/[^a-zA-Z0-9-_ ]/g, '').substring(0, 100);

    // Separate large text fields into their own files
    const htmlContent = data.html_content || '';
    const textContent = data.content || '';
    const transcript = data.transcript || '';
    const comments = data.comments;
    const contentAlignment = data.content_alignment;
    const transcriptWords = data.transcript_words;
    const ttsChunks = data.tts_chunks;
    const imageAltTextData = data.image_alt_text_data;

    // Build metadata object without the large fields
    const metadata = { ...data };
    delete metadata.html_content;
    delete metadata.content;
    delete metadata.transcript;
    delete metadata.comments;
    delete metadata.content_alignment;
    delete metadata.transcript_words;
    delete metadata.tts_chunks;
    delete metadata.image_alt_text_data;

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}.zip"`);

    const archive = archiver('zip', { zlib: { level: 9 } });
    archive.pipe(res);

    archive.append(JSON.stringify(metadata, null, 2), { name: 'metadata.json' });
    if (htmlContent) archive.append(htmlContent, { name: 'content.html' });
    if (textContent) archive.append(textContent, { name: 'content_plain.txt' });
    if (transcript) archive.append(transcript, { name: 'transcript.txt' });

    const jsonField = (val: any) => typeof val === 'string' ? val : JSON.stringify(val, null, 2);
    if (comments) archive.append(jsonField(comments), { name: 'comments.json' });
    if (contentAlignment) archive.append(jsonField(contentAlignment), { name: 'alignment.json' });
    if (transcriptWords) archive.append(jsonField(transcriptWords), { name: 'transcript_words.json' });
    if (ttsChunks) archive.append(jsonField(ttsChunks), { name: 'tts_chunks.json' });
    if (imageAltTextData) archive.append(jsonField(imageAltTextData), { name: 'image_alt_text.json' });

    await archive.finalize();
  } catch (error) {
    console.error('Error exporting content item:', error);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Failed to export content item' });
    }
  }
});

/** A job is working on the item, so its text must not change now. */
function isJobRunning(status: string | null, operation: string | null): boolean {
  return ['starting', 'fetching', 'extracting_content', 'generating_audio', 'generating_transcript'].includes(status || '')
    || (status === 'ready' && !!operation);
}

/** Puts a newly read text into an existing article, with the old one kept in its version
 *  history. Used by a refetch, and by the browser button for an article whose text was cut off. */
async function storeRefetchedArticle(id: string | number, userId: number, url: string, articleData: ArticleContent): Promise<void> {
  // Snapshot the current body before the refetch overwrites it (undoable via version history)
  const before = await query(
    'SELECT title, author, published_at, html_content, content, comments FROM content_items WHERE id = $1 AND user_id = $2',
    [id, userId]
  );
  if (before.rows.length > 0) {
    await snapshotContentVersion(id, userId, before.rows[0], 'refetch').catch((err) =>
      console.error('Failed to snapshot version before refetch:', err)
    );
  }

  const commentsJson = articleData.comments && articleData.comments.length > 0
    ? JSON.stringify(articleData.comments)
    : null;

  // Marked paragraphs whose text did not change stay marked (services/highlights.ts)
  const { html: newHtml, carried } = carryMarks(before.rows[0]?.html_content, articleData.cleaned_html);
  if (carried > 0) console.log(`Refetch: ${carried} marked paragraph(s) of article ${id} kept their mark`);

  // A refetch keeps the title, which the user may have changed. Only an X post still under
  // a title from X's own page takes the title the fetch gives now (its first words, or an X
  // Article's title): "Name (@handle) on X", or "X" from the page x.com answered with when
  // the post itself was not read (December 2026).
  const oldTitle = String(before.rows[0]?.title || '');
  const newTitle = isXPostUrl(url) && (/\(@[A-Za-z0-9_]+\) on X$/.test(oldTitle) || oldTitle === 'X') && articleData.title && articleData.title !== oldTitle
    ? articleData.title
    : null;

  // FIX 5: Update preview_picture during manual refetch
  await query(
    `UPDATE content_items SET
      title = COALESCE($13, title),
      html_content = $1,
      content = $2,
      author = COALESCE($3, author),
      published_at = COALESCE($4, published_at),
      karma = $5,
      agree_votes = $6,
      disagree_votes = $7,
      comments = $8,
      preview_picture = COALESCE($9, preview_picture),
      comment_source = $10,
      comment_count_total = $11,
      content_source = 'wallacast',
      wallabag_needs_push = TRUE,
      generation_status = 'completed',
      generation_progress = 100,
      current_operation = NULL,
      updated_at = NOW(),
      content_fetched_at = NOW()
    WHERE id = $12`,
    [
      newHtml,
      articleData.content,
      articleData.author || articleData.byline,
      articleData.published_date,
      articleData.karma,
      articleData.agree_votes,
      articleData.disagree_votes,
      commentsJson,
      articleData.lead_image_url || null,
      articleData.comment_source || null,
      articleData.comment_count_total || 0,
      id,
      newTitle,
    ]
  );

  if (newTitle) console.log(`Refetch: X post ${id} is now titled "${newTitle}"`);
}

/** How much longer a page from the browser button must be to replace the text of an article */
const MIN_LONGER_CHARS = 1000;

/**
 * An article the browser button sent that is already in the library: when the page holds clearly more
 * text than the item, the item was only the preview of a paid article, and it gets the full text.
 * Null when the item stays as it is.
 */
async function replaceCutOffText(id: number, userId: number, page: BrowserPage): Promise<Record<string, unknown> | null> {
  const load = () => query('SELECT * FROM content_items WHERE id = $1 AND user_id = $2', [id, userId]);
  const item = (await load()).rows[0];
  if (!item || item.type !== 'article' || !item.url || isJobRunning(item.generation_status, item.current_operation)) return null;
  const articleData = await fetchArticleContent(item.url, () => {}, page).catch(() => null);
  if (!articleData) return null;
  const chars = (text: string | null) => (text || '').replace(/\s+/g, '').length;
  if (chars(articleData.content) < chars(item.content) + MIN_LONGER_CHARS) return null;
  await storeRefetchedArticle(id, userId, item.url, articleData);
  console.log(`Article ${id}: the text from the browser button replaced a shorter one (${chars(item.content)} to ${chars(articleData.content)} characters)`);
  return (await load()).rows[0];
}

// Refetch content metadata and comments
router.post('/:id/refetch', async (req, res) => {
  try {
    const { id } = req.params;

    const contentResult = await query(
      'SELECT type, url, generation_status, current_operation FROM content_items WHERE id = $1 AND user_id = $2',
      [id, req.user!.userId]
    );

    if (contentResult.rows.length === 0) {
      return res.status(404).json({ error: 'Content not found' });
    }

    const { type, url, generation_status: status, current_operation: operation } = contentResult.rows[0];

    // A refetch writes its own status over a running job's, so the job looked finished and
    // could be started a second time (a second paid video transcript). It waits instead.
    if (isJobRunning(status, operation)) {
      return res.status(409).json({ error: 'This item is still being processed. Refetch it once that is done.' });
    }

    // A video refetches its YouTube details (title, channel, description, date, length,
    // counts, embed status and comments), for example after a YouTube key was added in
    // Settings, the same way the refresh job does (refreshVideoDetails). A value YouTube does
    // not give keeps the stored one. There is no body, so there is no version snapshot.
    const videoId = type === 'video' ? youtubeVideoId(url) : null;
    // A token's refetch counts as one item (items per hour and per 2 days)
    if (req.apiToken && (videoId || (type === 'article' && url))) {
      const r = await reserveItem(req.apiToken, 'refetch', String(id));
      if (!r.ok) return res.status(429).json({ error: r.message, limit: r.limit, max: r.max, used: r.used });
    }
    if (videoId) {
      (async () => {
        try {
          await query(
            'UPDATE content_items SET generation_status = $1, generation_progress = $2, current_operation = $3 WHERE id = $4',
            ['fetching', 10, 'fetching_article', id]
          );
          await refreshVideoDetails(Number(id), videoId, await youtubeApiKey(req.user!.userId));
          await query(
            `UPDATE content_items SET generation_status = 'completed', generation_progress = 100, current_operation = NULL
             WHERE id = $1`,
            [id]
          );
          console.log(`Refetch completed for video ${id}`);
        } catch (error) {
          console.error(`Refetch error for video ${id}:`, error);
          await query(
            "UPDATE content_items SET generation_status = $1, generation_error = $2, generation_progress = $3, current_operation = 'failed_refetch' WHERE id = $4",
            ['failed', (error as Error).message || 'Failed to refetch the video details', 0, id]
          ).catch(() => { /* swallow */ });
        }
      })();
      return res.json({ message: 'Refetch started' });
    }

    if (type !== 'article' || !url) {
      return res.status(400).json({ error: 'Refetch only available for articles and videos with URLs' });
    }

    (async () => {
      try {
        console.log(`Refetching metadata and comments for article ${id} from:`, url);

        // Mark an in-progress status so the card shows a spinner and so a failure is visible.
        await query(
          'UPDATE content_items SET generation_status = $1, generation_progress = $2, current_operation = $3 WHERE id = $4',
          ['fetching', 10, 'fetching_article', id]
        );

        await storeRefetchedArticle(id, req.user!.userId, url, await fetchArticleContent(url));
        console.log(`Refetch completed for article ${id}`);
      } catch (error) {
        console.error(`Refetch error for article ${id}:`, error);
        // Mark the failed step so the card's Retry re-runs a refetch (not audio gen).
        await query(
          "UPDATE content_items SET generation_status = $1, generation_error = $2, generation_progress = $3, current_operation = 'failed_refetch' WHERE id = $4",
          ['failed', (error as Error).message || 'Failed to refetch content', 0, id]
        ).catch(() => { /* swallow */ });
      }
    })();

    res.json({ message: 'Refetch started' });
  } catch (error) {
    console.error('Error starting refetch:', error);
    res.status(500).json({ error: 'Failed to start refetch' });
  }
});

// Highlights (frontend/src/highlights.ts explains both kinds). App sessions only: no API
// token reaches this route (TOKEN_ROUTES), the watch marks through the open app.
//   { blocks: [{ text, n }], marked }   an article's or text's paragraphs, as <mark> in its text
//   { range: { from, to }, marked: true } a podcast's or video's stretch of transcript
//   { at, marked: false }                 removes the transcript mark that holds the time `at`
// A mark is not an edit of the text, so it saves no version snapshot. Wallabag gets the text
// with its marks at the next sync.
router.post('/:id/marks', async (req, res) => {
  try {
    const userId = req.user!.userId;
    const { id } = req.params;
    const marked = req.body?.marked === true;
    const result = await query(
      'SELECT type, html_content, highlights FROM content_items WHERE id = $1 AND user_id = $2',
      [id, userId]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Content not found' });
    const row = result.rows[0];

    if (req.body?.range !== undefined || req.body?.at !== undefined) {
      if (row.type !== 'podcast_episode' && row.type !== 'video') {
        return res.status(400).json({ error: 'Only podcasts and videos have transcript marks' });
      }
      const ranges = cleanRanges(row.highlights);
      let next = ranges;
      if (marked) {
        const [range] = cleanRanges([req.body?.range]);
        if (!range) return res.status(400).json({ error: 'range must be { from, to } in seconds, from <= to' });
        next = withRange(ranges, range);
      } else {
        const at = Number(req.body?.at);
        if (!Number.isFinite(at)) return res.status(400).json({ error: 'at must be a time in seconds' });
        next = withoutRangeAt(ranges, at);
      }
      await query('UPDATE content_items SET highlights = $1::jsonb WHERE id = $2 AND user_id = $3', [
        next.length > 0 ? JSON.stringify(next) : null,
        id,
        userId,
      ]);
      console.log(`[Marks] item ${id}: ${marked ? 'marked' : 'unmarked'} transcript, ${next.length} mark(s) now`);
      return res.json({ highlights: next });
    }

    const refs = cleanRefs(req.body?.blocks);
    if (refs.length === 0) return res.status(400).json({ error: 'blocks must name at least one paragraph as { text, n }' });
    if (!row.html_content) return res.status(400).json({ error: 'This item has no text to mark' });
    const { html, changed } = setHtmlMarks(row.html_content, refs, marked);
    if (changed > 0) {
      await query(
        'UPDATE content_items SET html_content = $1, wallabag_needs_push = TRUE, updated_at = NOW() WHERE id = $2 AND user_id = $3',
        [html, id, userId]
      );
    }
    console.log(`[Marks] item ${id}: ${marked ? 'marked' : 'unmarked'} ${changed} of ${refs.length} paragraph(s)`);
    res.json({ html_content: html, changed });
  } catch (error) {
    console.error('Error changing marks:', error);
    res.status(500).json({ error: 'Failed to change the marks' });
  }
});

// List version-history snapshots for an item (lean metadata only, no html bodies).
router.get('/:id/versions', async (req, res) => {
  try {
    const { id } = req.params;
    const result = await query(
      `SELECT id, source, title, created_at,
              octet_length(COALESCE(html_content, '')) AS html_bytes,
              (comments IS NOT NULL) AS has_comments
       FROM content_versions
       WHERE content_item_id = $1 AND user_id = $2
       ORDER BY created_at DESC`,
      [id, req.user!.userId]
    );
    res.json(result.rows);
  } catch (error) {
    console.error('Error listing content versions:', error);
    res.status(500).json({ error: 'Failed to list versions' });
  }
});

// Fetch a single version's full body (for viewing before restoring).
router.get('/:id/versions/:versionId', async (req, res) => {
  try {
    const { id, versionId } = req.params;
    const result = await query(
      `SELECT id, source, title, author, published_at, html_content, content, comments, created_at
       FROM content_versions
       WHERE id = $1 AND content_item_id = $2 AND user_id = $3`,
      [versionId, id, req.user!.userId]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Version not found' });
    res.json(result.rows[0]);
  } catch (error) {
    console.error('Error fetching content version:', error);
    res.status(500).json({ error: 'Failed to fetch version' });
  }
});

// Restore a previous version. Snapshots the CURRENT body first (so restore is undoable),
// then overwrites the item's body from the chosen version. Like an edit/refetch, this leaves
// audio + read-along untouched-but-outdated.
router.post('/:id/versions/:versionId/restore', async (req, res) => {
  try {
    const { id, versionId } = req.params;

    const v = await query(
      `SELECT title, author, published_at, html_content, content, comments FROM content_versions
       WHERE id = $1 AND content_item_id = $2 AND user_id = $3`,
      [versionId, id, req.user!.userId]
    );
    if (v.rows.length === 0) return res.status(404).json({ error: 'Version not found' });
    const version = v.rows[0];

    const cur = await query(
      'SELECT title, author, published_at, html_content, content, comments FROM content_items WHERE id = $1 AND user_id = $2',
      [id, req.user!.userId]
    );
    if (cur.rows.length === 0) return res.status(404).json({ error: 'Content not found' });

    await snapshotContentVersion(id, req.user!.userId, cur.rows[0], 'restore').catch((err) =>
      console.error('Failed to snapshot before restore:', err)
    );

    const commentsValue =
      version.comments == null
        ? null
        : typeof version.comments === 'string'
          ? version.comments
          : JSON.stringify(version.comments);

    // COALESCE: snapshots from before migration 024 have NULL author/published_at
    // (and a hypothetical NULL title), so a restore keeps the item's current value
    // rather than wiping it. Trade-off: a restore cannot CLEAR a field that was
    // genuinely empty at snapshot time, which is fine for byline metadata.
    await query(
      `UPDATE content_items SET
         title = COALESCE($1, title),
         author = COALESCE($2, author),
         published_at = COALESCE($3, published_at),
         html_content = $4, content = $5, comments = $6,
         content_source = 'wallacast', content_fetched_at = NOW(), updated_at = NOW(),
         wallabag_needs_push = TRUE
       WHERE id = $7 AND user_id = $8`,
      [version.title, version.author, version.published_at, version.html_content, version.content, commentsValue, id, req.user!.userId]
    );

    res.json({ message: 'Version restored' });
  } catch (error) {
    console.error('Error restoring content version:', error);
    res.status(500).json({ error: 'Failed to restore version' });
  }
});

// Generate TTS for an article
router.post('/:id/generate-audio', async (req, res) => {
  try {
    const { id } = req.params;
    const { regenerate, exclude_comments } = req.body;
    const token = req.apiToken;

    // Never audio_data (the old BLOB)
    const contentResult = await query(
      `SELECT id, user_id, type, url, content, html_content, comments, comment_source, generation_status,
              generation_progress, audio_url, duration, comment_count_total, image_alt_text_data
         FROM content_items WHERE id = $1 AND user_id = $2`,
      [id, req.user!.userId]
    );

    if (contentResult.rows.length === 0) {
      return res.status(404).json({ error: 'Content not found' });
    }

    const contentItem = contentResult.rows[0];
    console.log(`[generate-audio] id=${id} comment_count_total=${contentItem.comment_count_total} exclude_comments=${exclude_comments} regenerate=${regenerate}`);

    if (contentItem.type !== 'article' && contentItem.type !== 'text') {
      return res.status(400).json({ error: 'TTS only available for articles and text' });
    }

    // A running audio job (AUDIO_IN_FLIGHT) is never started twice: a token is refused even
    // with regenerate, so it cannot double the automatic audio of an item it just added. The
    // app's Regenerate may restart a job (a stuck one, for example).
    if ((!regenerate || token) && AUDIO_IN_FLIGHT.includes(contentItem.generation_status)) {
      return res.status(409).json({
        error: 'Audio generation already in progress',
        code: 'audio_in_progress',
        generation_status: contentItem.generation_status,
        generation_progress: contentItem.generation_progress
      });
    }

    // A token that asks for audio an item already has gets it refused, so a request for audio
    // the automatic generation already made costs nothing. regenerate: true makes it again.
    if (token && contentItem.audio_url && !regenerate) {
      return res.status(409).json({
        error: 'This item already has audio. Send regenerate: true to make it again.',
        code: 'audio_exists',
        ...audioFields(contentItem),
      });
    }

    if (regenerate && contentItem.audio_url) {
      console.log(`Regenerating: Will replace existing audio data`);
    }

    // Comments: the app narrates them unless exclude_comments, when the settings narrate comments
    // from the item's source. A token without exclude_comments follows the settings as they are
    // today, the comment limit included (audioEstimate). A token is charged for what is narrated.
    let excludeComments = !!exclude_comments;
    let estimate: Awaited<ReturnType<typeof audioEstimate>> | null = null;
    if (token) {
      estimate = await audioEstimate(contentItem, typeof exclude_comments === 'boolean' ? exclude_comments : undefined);
      excludeComments = !estimate.comments_narrated;
      if (!(await tokenMayGenerate(req, res, 'audio', estimate.audio_minutes, Number(id)))) return;
    }

    await query(
      'UPDATE content_items SET generation_status = $1, generation_progress = $2, generation_error = NULL, current_operation = $3 WHERE id = $4',
      ['generating_audio', 0, 'audio', id]
    );

    generateAudioForContent(parseInt(id), !!regenerate, excludeComments)
      .then((result) => {
        console.log(`Audio generation pipeline started for ${id}`);
        // Note: Final status will be set by transcription/alignment handler
      })
      .catch(async (error) => {
        console.error('Background audio generation error:', error);
        await query(
          'UPDATE content_items SET generation_status = $1, generation_error = $2, generation_progress = $3, current_operation = NULL WHERE id = $4',
          ['failed', error.message || 'Failed to generate audio', 0, id]
        );
      });

    res.json({
      message: 'Audio generation started',
      generation_status: 'generating_audio',
      generation_progress: 0,
      ...(estimate || {}),
    });
  } catch (error) {
    console.error('Error starting TTS generation:', error);
    res.status(500).json({ error: 'Failed to start audio generation' });
  }
});

// Generate (or regenerate) summaries. Articles/texts summarize their body (+ comments);
// podcast episodes summarize their transcript. Runs independently of audio generation,
// uses its own `summary_status` field so both can be in progress at the same time.
// For podcasts WITHOUT a transcript: pass `generate_transcript: true` to first run Whisper
// and then summarize (the frontend shows a confirmation before doing this); without the
// flag the request is rejected with code 'no_transcript' so the frontend can warn.
router.post('/:id/generate-summary', async (req, res) => {
  try {
    const { id } = req.params;
    const generateTranscript = req.body?.generate_transcript === true;
    // Optional explicit answer from the bulk dialogs: true/false override the
    // auto_generate_summary_audio setting, absent (undefined) follows it.
    const generateAudio = typeof req.body?.generate_audio === 'boolean' ? req.body.generate_audio : undefined;

    const contentResult = await query(
      'SELECT id, type, url, duration, summary_status, transcript, audio_url, generation_status, title, author, published_at, comments FROM content_items WHERE id = $1 AND user_id = $2',
      [id, req.user!.userId]
    );

    if (contentResult.rows.length === 0) {
      return res.status(404).json({ error: 'Content not found' });
    }

    const contentItem = contentResult.rows[0];

    if (contentItem.type !== 'article' && contentItem.type !== 'text' && contentItem.type !== 'podcast_episode' && contentItem.type !== 'video') {
      return res.status(400).json({ error: 'Summaries are not available for this content type' });
    }

    if (contentItem.summary_status === 'generating') {
      return res.status(409).json({
        error: 'Summary generation already in progress',
        summary_status: 'generating',
      });
    }

    // Podcasts and videos summarize their transcript
    const isVideo = contentItem.type === 'video';
    const needsTranscript = (contentItem.type === 'podcast_episode' || isVideo) && !(contentItem.transcript || '').trim();

    if (needsTranscript && !generateTranscript) {
      return res.status(400).json({
        error: isVideo
          ? 'This video has no transcript yet. Generate the transcript first.'
          : 'This podcast episode has no transcript yet. Generate the transcript first.',
        code: 'no_transcript',
      });
    }
    if (needsTranscript && !isVideo && !contentItem.audio_url) {
      return res.status(400).json({ error: 'Episode has no audio to transcribe' });
    }
    if (needsTranscript && contentItem.generation_status === 'generating_transcript') {
      return res.status(409).json({ error: 'Transcription already in progress' });
    }

    // A token pays for what it starts: a transcript first only with generate_transcript, and
    // the summary audio only when it asks for it (generate_audio) with generate_summary_audio,
    // never because of the app's own auto settings
    let summaryAudio = generateAudio;
    if (req.apiToken) {
      const token = req.apiToken;
      if (needsTranscript && !token.permissions.includes('generate_transcript')) {
        return res.status(403).json({ error: 'This token needs the generate_transcript permission to transcribe first' });
      }
      const isEpisode = contentItem.type === 'podcast_episode' || isVideo;
      const minutes = isEpisode
        ? episodeSummaryMinutes(contentItem.duration)
        : summaryMinutes(await itemTextChars(Number(id), req.user!.userId));
      if (needsTranscript && !(await tokenMayGenerate(req, res, 'transcript', episodeMinutes(contentItem.duration), Number(id)))) return;
      if (!(await tokenMayGenerate(req, res, 'summary', minutes, Number(id)))) return;
      summaryAudio = generateAudio === true && token.permissions.includes('generate_summary_audio')
        && (await reserveMinutes(token, SUMMARY_AUDIO_MINUTES, 'summary_audio', Number(id))).ok;
    }

    await query(
      'UPDATE content_items SET summary_status = $1 WHERE id = $2',
      ['generating', id]
    );

    const runSummary = () =>
      generateSummaryForContent(parseInt(id), { generateAudio: summaryAudio })
        .then(() => console.log(`Summary generation finished for ${id}`))
        .catch(async (error) => {
          console.error('Background summary generation error:', error);
          await query(
            'UPDATE content_items SET summary_status = $1 WHERE id = $2',
            ['failed', id]
          ).catch(() => { /* swallow */ });
        });

    if (needsTranscript) {
      // Transcript-then-summary chain (same transcription flow as routes/transcription.ts)
      await query(
        'UPDATE content_items SET generation_status = $1, generation_progress = $2, generation_error = NULL, current_operation = $3 WHERE id = $4',
        ['generating_transcript', 0, 'transcript', id]
      );
      console.log(`Starting transcription (for summary) for content ${id}`);
      const transcription = isVideo
        ? transcribeYouTubeVideo(req.user!.userId, contentItem.url, contentItem.duration ? Number(contentItem.duration) : null)
        : transcribeWithTimestamps(contentItem.audio_url, req.user!.userId,
          contentItem.type === 'podcast_episode' ? { id: Number(id), cacheHost: shouldCachePodcastHost(contentItem.audio_url) } : undefined);
      transcription
        .then(async (result) => {
          console.log(`Transcription complete for ${id} (${result.words.length} words), starting summary`);
          await query(
            'UPDATE content_items SET transcript = $1, transcript_words = $2, generation_status = $3, generation_progress = $4, current_operation = NULL, updated_at = CURRENT_TIMESTAMP, wallabag_needs_push = TRUE WHERE id = $5 AND user_id = $6',
            [result.text, JSON.stringify(result.words), 'completed', 100, id, req.user!.userId]
          );
          await runSummary();
        })
        .catch(async (error) => {
          console.error('Background transcription (for summary) error:', error);
          await query(
            'UPDATE content_items SET generation_status = $1, generation_error = $2, generation_progress = $3, current_operation = NULL, summary_status = $4 WHERE id = $5 AND user_id = $6',
            ['failed', error.message || 'Failed to transcribe', 0, 'failed', id, req.user!.userId]
          ).catch(() => { /* swallow */ });
        });
    } else {
      runSummary();
    }

    res.json({ message: 'Summary generation started', summary_status: 'generating' });
  } catch (error) {
    console.error('Error starting summary generation:', error);
    res.status(500).json({ error: 'Failed to start summary generation' });
  }
});

// Generate (or regenerate) TTS audio of the item's summary (comment summary included).
// Requires an existing summary. Runs on its own summary_audio_status column, so it can
// overlap main audio generation and summary text generation. No transcription and no
// alignment are chained (the summary tab has no read-along by design).
router.post('/:id/generate-summary-audio', async (req, res) => {
  try {
    const { id } = req.params;

    const contentResult = await query(
      'SELECT id, summary, summary_audio_status FROM content_items WHERE id = $1 AND user_id = $2',
      [id, req.user!.userId]
    );

    if (contentResult.rows.length === 0) {
      return res.status(404).json({ error: 'Content not found' });
    }

    const contentItem = contentResult.rows[0];

    if (!(contentItem.summary || '').trim()) {
      return res.status(400).json({
        error: 'This item has no summary yet. Generate a summary first.',
        code: 'no_summary',
      });
    }

    if (contentItem.summary_audio_status === 'generating') {
      return res.status(409).json({
        error: 'Summary audio generation already in progress',
        summary_audio_status: 'generating',
      });
    }

    if (!(await tokenMayGenerate(req, res, 'summary_audio', SUMMARY_AUDIO_MINUTES, Number(id)))) return;

    // Set the status before responding so the frontend's next status poll sees it
    // even if the background job has not started yet.
    await query(
      'UPDATE content_items SET summary_audio_status = $1, summary_audio_error = NULL WHERE id = $2',
      ['generating', id]
    );

    generateSummaryAudioForContent(parseInt(id))
      .then(() => console.log(`Summary audio generation finished for ${id}`))
      .catch((error) => console.error('Background summary audio generation error:', error));

    res.json({ message: 'Summary audio generation started', summary_audio_status: 'generating' });
  } catch (error) {
    console.error('Error starting summary audio generation:', error);
    res.status(500).json({ error: 'Failed to start summary audio generation' });
  }
});

// Cancel ongoing audio generation
router.post('/:id/cancel-generation', async (req, res) => {
  try {
    const { id } = req.params;

    // Verify content belongs to user
    const contentResult = await query(
      'SELECT id, generation_status FROM content_items WHERE id = $1 AND user_id = $2',
      [id, req.user!.userId]
    );

    if (contentResult.rows.length === 0) {
      return res.status(404).json({ error: 'Content not found' });
    }

    const currentStatus = contentResult.rows[0].generation_status;

    // Only allow cancelling if currently generating
    if (!currentStatus || currentStatus === 'idle' || currentStatus === 'completed' || currentStatus === 'failed') {
      return res.status(400).json({ error: 'No generation in progress' });
    }

    // Mark as cancelled
    await query(
      'UPDATE content_items SET generation_status = $1, generation_error = $2, generation_progress = $3, current_operation = NULL WHERE id = $4',
      ['failed', 'Cancelled by user', 0, id]
    );

    console.log(`Generation cancelled for content ${id}`);

    res.json({ message: 'Generation cancelled successfully' });
  } catch (error) {
    console.error('Error cancelling generation:', error);
    res.status(500).json({ error: 'Failed to cancel generation' });
  }
});

export default router;
