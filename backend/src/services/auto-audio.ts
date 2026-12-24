import { getUserSetting } from './ai-providers.js';
import { isEAForumUrl } from './article-fetcher.js';
import { ImageAltTextService } from './image-alt-text.js';
import { commentChars, textMinutes } from './token-limits.js';

/** The item fields that decide what an article's audio narrates. */
export interface NarratedItem {
  user_id: number;
  url?: string | null;
  content?: string | null;
  html_content?: string | null;
  comments?: unknown;
  comment_source?: string | null;
  /** The image descriptions of the last audio, when the item has them */
  image_alt_text_data?: any;
}

/** Characters an article may have before "Only under N characters" skips its automatic
 *  audio, when the setting is on but holds no valid number. */
export const DEFAULT_AUTO_AUDIO_MAX_CHARS = 30000;

/** Whether the user's settings narrate this item's comments. EA Forum and LessWrong comments
 *  follow narrate_ea_forum_comments, Substack comments narrate_substack_comments (both on by
 *  default), and comments from anywhere else are always narrated. */
export async function settingsNarrateComments(item: NarratedItem): Promise<boolean> {
  const isLessWrong = item.comment_source === 'lesswrong' || (item.url ? item.url.includes('lesswrong.com') : false);
  const isEAForum = item.comment_source === 'ea_forum' || isEAForumUrl(item.url);
  const isSubstack = item.comment_source === 'substack'
    || (!item.comment_source && (!!item.url?.includes('substack.com') || !!item.html_content?.includes('substackcdn.com')));
  if (isLessWrong || isEAForum) return (await getUserSetting(item.user_id, 'narrate_ea_forum_comments')) !== 'false';
  if (isSubstack) return (await getUserSetting(item.user_id, 'narrate_substack_comments')) !== 'false';
  return true;
}

/** The characters the image descriptions add to the item's audio, 0 when Settings has them off */
async function imageNarrationChars(item: NarratedItem): Promise<number> {
  if ((await getUserSetting(item.user_id, 'image_alt_text_enabled')) === 'false') return 0;
  return ImageAltTextService.narrationChars(item.html_content, item.image_alt_text_data);
}

/** The characters the length cap counts: the body's text and its image descriptions, plus its
 *  comments when the settings narrate them. */
export async function narratedChars(item: NarratedItem): Promise<number> {
  const body = String(item.content || item.html_content || '').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim().length;
  const comments = item.comments && (await settingsNarrateComments(item)) ? commentChars(item.comments) : 0;
  return body + (await imageNarrationChars(item)) + comments;
}

/** The length cap on automatic article audio (auto_audio_cap_enabled with
 *  auto_audio_max_chars): `{ chars, max }` when the item is over it, null when it fits or
 *  the cap is off. Manual generation checks neither this nor the comment cutoff below. */
export async function overAutoAudioCap(item: NarratedItem): Promise<{ chars: number; max: number } | null> {
  const [on, maxSetting] = await Promise.all([
    getUserSetting(item.user_id, 'auto_audio_cap_enabled'),
    getUserSetting(item.user_id, 'auto_audio_max_chars'),
  ]);
  if (on !== 'true') return null;
  const parsed = parseInt(maxSetting || '', 10);
  const max = Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_AUTO_AUDIO_MAX_CHARS;
  const chars = await narratedChars(item);
  return chars > max ? { chars, max } : null;
}

/** The comment limit "No auto-generating articles with over N comments" (max_narrated_comments,
 *  default 50, replies included). */
export async function maxNarratedComments(userId: number): Promise<number> {
  return parseInt((await getUserSetting(userId, 'max_narrated_comments')) || '', 10) || 50;
}

/** Why automatic audio skips this article, or null when it may run: more comments than
 *  max_narrated_comments (only when its comments are narrated), or, with `lengthCap`, over
 *  the length cap above. */
export async function autoAudioSkipReason(
  item: NarratedItem & { comment_count_total?: number | null },
  lengthCap = true,
): Promise<string | null> {
  const count = Number(item.comment_count_total) || 0;
  if (count > 0 && (await settingsNarrateComments(item))) {
    const max = await maxNarratedComments(item.user_id);
    if (count > max) return `${count} comments is more than your maximum of ${max} narrated comments`;
  }
  if (lengthCap) {
    const over = await overAutoAudioCap(item);
    if (over) return `${over.chars} characters is more than your maximum of ${over.max} for automatic audio`;
  }
  return null;
}

/** The settings audioEstimate applies: whether they narrate comments from the item's source
 *  (settingsNarrateComments), max_narrated_comments, and whether the audio describes images
 *  (image_alt_text_enabled). */
export interface NarrationRules { narrateSource: boolean; maxComments: number; describeImages: boolean }

/** What article audio made now holds and what it costs an API token. Comments count when
 *  they would be narrated:
 *  - excludeComments true: never.
 *  - excludeComments false: when the settings narrate comments from the item's source, the
 *    rule the app's Generate button follows.
 *  - excludeComments undefined, a token's default: as with false, and only when the item has
 *    no more comments than max_narrated_comments.
 *  narrated_chars is the plain text (`content`), the image descriptions
 *  (ImageAltTextService.narrationChars) and those comments, the count the minute limits
 *  charge in POST /:id/generate-audio, and audio_minutes is that count at CHARS_PER_MINUTE
 *  (900, at least 1). The real audio is usually a little shorter or longer: the narration
 *  script changes the text, and descriptions not made yet count an average. */
export function estimateAudio(
  item: Pick<NarratedItem, 'content' | 'html_content' | 'comments' | 'image_alt_text_data'> & { comment_count_total?: number | null },
  rules: NarrationRules,
  excludeComments?: boolean,
): { narrated_chars: number; audio_minutes: number; comments_narrated: boolean } {
  const commentText = commentChars(item.comments);
  const narrateComments = excludeComments !== true && commentText > 0 && rules.narrateSource
    && (excludeComments === false || (Number(item.comment_count_total) || 0) <= rules.maxComments);
  const imageChars = rules.describeImages ? ImageAltTextService.narrationChars(item.html_content, item.image_alt_text_data) : 0;
  const narrated_chars = String(item.content || '').length + imageChars + (narrateComments ? commentText : 0);
  return { narrated_chars, audio_minutes: textMinutes(narrated_chars), comments_narrated: narrateComments };
}

/** estimateAudio with the user's settings as they are now. */
export async function audioEstimate(
  item: NarratedItem & { comment_count_total?: number | null },
  excludeComments?: boolean,
): Promise<{ narrated_chars: number; audio_minutes: number; comments_narrated: boolean }> {
  const describeImages = (await getUserSetting(item.user_id, 'image_alt_text_enabled')) !== 'false';
  const rules: NarrationRules = commentChars(item.comments) > 0 && excludeComments !== true
    ? { narrateSource: await settingsNarrateComments(item), maxComments: await maxNarratedComments(item.user_id), describeImages }
    : { narrateSource: false, maxComments: 0, describeImages };
  return estimateAudio(item, rules, excludeComments);
}

/** The generation statuses of a running audio job. Auto-generation sets 'starting' first, so
 *  the whole set counts, not only 'generating_audio'. 'ready' means the audio is saved and its
 *  read-along transcript is being made. */
export const AUDIO_IN_FLIGHT = [
  'starting', 'fetching', 'extracting_content', 'content_ready',
  'generating_audio', 'generating_transcript', 'ready',
];

/** The audio fields API tokens see (GET /index, the Markdown routes, a refused generate-audio):
 *  - has_audio: Wallacast has audio to play, an article's or text's narration or a podcast
 *    episode. Videos play in YouTube's player, so they never count.
 *  - audio_duration_seconds: its length, null without audio or when unknown.
 *  - audio_generating: an audio job runs for this article or text now. */
export function audioFields(row: { type: string; audio_url?: string | null; duration?: number | string | null; generation_status?: string | null }) {
  const hasAudio = !!row.audio_url && ['article', 'text', 'podcast_episode'].includes(row.type);
  return {
    has_audio: hasAudio,
    audio_duration_seconds: hasAudio && Number(row.duration) > 0 ? Math.round(Number(row.duration)) : null,
    audio_generating: (row.type === 'article' || row.type === 'text') && AUDIO_IN_FLIGHT.includes(row.generation_status || ''),
  };
}
