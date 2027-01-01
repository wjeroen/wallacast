export interface Comment {
  username: string;
  date?: string;
  karma?: number;
  extendedScore?: Record<string, number>; // Dynamic reactions (agree, disagree, love, etc.)
  content: string;
  replies?: Comment[];
}

export interface ContentItem {
  id: number;
  // 'video' is a YouTube video, played in YouTube's embedded player (url = its watch address)
  type: 'article' | 'podcast_episode' | 'pdf' | 'text' | 'video';
  title: string;
  url?: string;
  // The library list and the queue send only the start of the text (LIST_TEXT_CHARS in the
  // backend) and its full length in content_chars. Read the length with textLength().
  content?: string;
  content_chars?: number;
  html_content?: string;
  author?: string;
  description?: string;
  preview_picture?: string;  // Renamed from thumbnail_url (Wallabag compatibility)
  audio_url?: string;
  transcript?: string;
  // Word timestamps. The column is JSONB, so the API delivers a parsed ARRAY of
  // { word, start, end } at runtime. Consumers must accept both shapes (see
  // AudioPlayer.tsx parsedTranscriptWords and markdown.ts timestampedTranscript).
  transcript_words?: string | Array<{ word: string; start: number; end: number }>;
  // The list endpoints (library, queue, update answers) send only whether word timestamps
  // exist, never the timestamps: read it with hasWordTimings() in format.ts.
  has_word_timings?: boolean;
  // A podcast's or video's marked stretches of transcript, { from, to } in seconds (JSONB,
  // highlights.ts). Articles keep their marks as <mark> in html_content instead. GET /:id only.
  highlights?: Array<{ from: number; to: number }> | null;
  tts_chunks?: string; // JSON string of TTS chunk metadata
  content_alignment?: string; // JSON string of content-to-transcript alignment data
  duration?: number;
  file_size?: number;
  podcast_id?: number;
  podcast_show_name?: string; // Display name of the podcast show for episodes
  episode_number?: number;
  published_at?: string;
  karma?: number; // EA Forum karma/upvotes
  agree_votes?: number; // EA Forum agree votes
  disagree_votes?: number; // EA Forum disagree votes
  comments?: Comment[]; // Parsed comments with metadata
  comment_count?: number; // All comments, replies included (comment_count_total), so lists need not load the comments. For a video, YouTube's total
  // Where the comments came from (migration 017). Returned only by GET /:id. Null for
  // older items fetched before the column existed, callers fall back to URL detection.
  comment_source?: 'ea_forum' | 'lesswrong' | 'substack' | 'youtube' | null;
  // Videos only, from the YouTube Data API (null without a YouTube key). comments holds
  // YouTube's most relevant comment threads.
  view_count?: number | null;
  // Why YouTube's embedded player cannot play the video, so it plays only on YouTube
  embed_blocked?: 'not_embeddable' | 'age_restricted' | null;
  is_starred: boolean;  // Renamed from is_favorite (Wallabag: starred)
  is_archived: boolean;
  tags?: string[];  // The user's own tags, normalized (lowercase). Type tags (article/text/podcast/video) are derived from `type`, never stored
  content_source?: 'wallabag' | 'wallacast';  // Who fetched the content
  wallabag_id?: number;  // ID in Wallabag (for sync)
  wallabag_updated_at?: string;  // Last update in Wallabag (for conflict resolution)
  playback_position: number;
  // Deprecated: per-item speed is no longer used. Global playback speed lives in
  // user settings + localStorage since migration 011. Kept for backward compatibility
  // with the API payload.
  playback_speed: number;
  last_played_at?: string;
  generation_status?: 'idle' | 'starting' | 'fetching' | 'extracting_content' | 'content_ready' | 'generating_audio' | 'generating_transcript' | 'ready' | 'completed' | 'failed';
  generation_progress?: number;
  generation_error?: string;
  current_operation?: 'initialization' | 'content_extraction' | 'audio_generation' | 'concatenating_audio' | 'audio' | 'transcript' | string;
  created_at: string;
  updated_at: string;
  content_fetched_at?: string; // When the article was last fetched/refetched from the web
  audio_generated_at?: string; // When TTS narration was last generated
  // Summaries (Twitter-thread style). Generated independently of audio.
  summary?: string; // Article-body summary (paragraphs separated by blank lines)
  comment_summary?: string; // Comment-discussion summary (optional)
  summary_status?: 'idle' | 'generating' | 'completed' | 'failed' | 'skipped';
  summary_generated_at?: string; // When the summary was last generated
  summary_error?: string; // Error message when summary_status === 'failed', the reason when 'skipped' (an API token's limit). Shown on cards
  // Summary audio: TTS of the summary as a second independent audio (no read-along).
  summary_audio_url?: string; // Our audio endpoint with ?variant=summary (+ token, added at serialization)
  summary_audio_duration?: number; // Seconds
  summary_audio_status?: 'idle' | 'generating' | 'completed' | 'failed' | 'skipped';
  summary_audio_error?: string; // Error message when summary_audio_status === 'failed', the reason when 'skipped'
  summary_audio_generated_at?: string; // Also the cache-buster for the summary audio URL
  summary_playback_position?: number; // Separate saved position, never mixed with playback_position
  heard_at?: string | null; // When the audio last counted as heard (the heard check, AudioPlayer)
  summary_heard_at?: string | null; // The same for the summary audio
  // A podcast episode's own loudness in stereo terms (LUFS, the server measures the whole file),
  // and how many dB the player turns it down (0, or negative when louder than -14)
  loudness_lufs?: number | null;
  playback_gain_db?: number;
  // The server keeps a normalized copy of this podcast episode (backend podcast-cache.ts)
  has_audio_copy?: boolean;
  versions_count?: number; // Number of history snapshots. GET /:id only; gates the History tab instantly (the version list itself still loads async)
}

// A snapshot of an article/text body saved before an edit/refetch/restore (version history).
export interface ContentVersion {
  id: number;
  source: 'fetch' | 'refetch' | 'edit' | 'restore' | 'sync';
  title?: string;
  author?: string | null;       // null on snapshots from before migration 024
  published_at?: string | null; // null on snapshots from before migration 024
  created_at: string;
  html_bytes?: number;      // present in the lean list response
  has_comments?: boolean;   // present in the lean list response
  html_content?: string;    // present when fetching a single version
  content?: string;
  comments?: Comment[] | string;
}

export interface Podcast {
  id: number;
  title: string;
  author?: string;
  description?: string;
  feed_url: string;
  website_url?: string;
  preview_picture?: string;  // Renamed from thumbnail_url (Wallabag compatibility)
  category?: string;
  language?: string;
  // Feed type: 'podcast' (audio enclosures), 'newsletter' (text) or 'youtube' (a
  // YouTube channel feed, fetchPodcastDetails). The DB column still permits 'blog',
  // but nothing writes it, so it is left out of this union.
  type?: 'podcast' | 'newsletter' | 'youtube';
  is_subscribed: boolean;
  last_fetched_at?: string;
  created_at: string;
  updated_at: string;
}

/**
 * Manual queue item returned from GET /queue. The backend joins queue_items
 * with content_items and aliases the queue columns (queue_id / queue_position /
 * queue_added_at) so they don't collide with the ContentItem fields spread in.
 */
export interface QueueItem extends ContentItem {
  queue_id: number;
  queue_position: number;
  queue_added_at: string;
}

export interface Settings {
  [key: string]: string;
}

export interface User {
  id: number;
  username: string;
  email: string | null;
  display_name: string | null;
  is_active: boolean;
  created_at: string;
  // True when this session is the shared read-only demo account (computed by the
  // backend from DEMO_USERNAME, never stored in the users table).
  demo?: boolean;
}

export interface AuthTokens {
  accessToken: string;
  refreshToken: string;
  user: User;
}

// One bookmark (highlights.ts) as the library's Bookmarks filter shows it: the text of a marked
// paragraph, or a marked stretch of a podcast's or video's transcript with the second it
// starts at.
export interface ItemBookmark {
  text: string;
  at?: number;
}

// A bookmark tapped in the library: the player opens item `id` with that bookmark in view.
// `index`: its place among the item's bookmarks.
export interface BookmarkTarget extends ItemBookmark {
  id: number;
  index: number;
}
