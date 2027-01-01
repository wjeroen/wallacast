import fs from 'fs/promises';
import path from 'path';
import { devNull } from 'os';
import ffmpeg from 'fluent-ffmpeg';
// RESTORED: JSDOM for robust HTML cleaning (fixes empty comments)
import { JSDOM } from 'jsdom';
import { query } from '../database/db.js';
import { getTempDir } from '../config/storage.js';
import { saveAudioFile } from './audio-storage.js';
import { getAudioDuration } from './audio-utils.js';
import { PROCESSING_CONFIG, SPEECH_BITRATE } from '../config/processing.js';
import { getTTSClientForUser, getTTSOptionsForUser, getChatClientForJob, getUserSetting, pickRandomTTSVoice, chatInputCharCap } from './ai-providers.js';
import { transcribeWithTimestamps } from './transcription.js';
import { ImageAltTextService, imageNarration } from './image-alt-text.js';
import { generateLLMAlignment } from './llm-alignment.js';
import { resolveCustomPrompt } from './prompt-resolver.js';
import { settingsNarrateComments } from './auto-audio.js';
import { logMemory } from './memory-log.js';
import { cutText, wholeEnd } from './text-cut.js';
import { isXPostHtml } from './x-post.js';
import { PHRASES, languageOf, narrationLanguageRules, spokenDate, spokenLanguageFor, spokenReactions, type SpokenLanguage } from './narration-language.js';
import { googleVoiceFor, GOOGLE_MAX_BYTES } from './google-tts.js';

// Default scriptwriter prompts (user-editable via Settings -> prompt-registry.ts). The main prompt
// turns article HTML into a TTS script; the retry addendum is appended when the first pass drops
// image descriptions. {inputImageCount} is filled at call time. WARNING: verbatim preservation is
// critical here, a careless override can make audio summarize or drop content.
export const NARRATION_SCRIPT_DEFAULT = `You are a scriptwriter for an audio narration service.

 Your goal is to rewrite the provided HTML article into a plain text script optimized for Text-to-Speech (TTS).

 CRITICAL INSTRUCTION: You must preserve the author's original words exactly as they are written, VERBATIM.
 DO NOT summarize.
 DO NOT rewrite sentences.
 DO NOT simplify the language.

 The ONLY changes you are allowed to make:
 * Remove "junk" text that is not part of the article (navigation menus, footers, "share this", "related posts", advertisements).
 * Expand abbreviations that are hard to pronounce (e.g., "St." -> "Saint").
 * Write ALL numbers, currencies, symbols, and units as fully spoken words, exactly the way a human would say them out loud. This is CRITICAL. The TTS engine reads character by character and will produce gibberish if you leave symbols or digits. Examples:
   - "$25.30" -> "twenty-five dollars and thirty cents"
   - "$1,200" -> "twelve hundred dollars"
   - "€100.000" -> "one hundred thousand euros"
   - "£50m" -> "fifty million pounds"
   - "3.5%" -> "three point five percent"
   - "10x" -> "ten times"
   - "§4.2" -> "section four point two"
   - "1955" (as a year) -> "nineteen fifty-five"
   - "2024" (as a year) -> "twenty twenty-four"
   - "1990s" -> "nineteen nineties"
   - "80,000" -> "eighty thousand"
   - "3,456,789" -> "three million, four hundred fifty-six thousand, seven hundred eighty-nine"
   - "#5" -> "number five"
   - "100k" -> "one hundred thousand"
   - "~50" -> "approximately fifty"
   - "<10" -> "less than ten"
   - ">90%" -> "more than ninety percent"
   - "2+2=4" -> "two plus two equals four"
   - "1/3" -> "one third"
   - "3:1 ratio" -> "three to one ratio"
   - "24/7" -> "twenty-four seven"
   - "5'11"" -> "five foot eleven"
   - "20°C" -> "twenty degrees Celsius"
 * End every header (h1, h2, h3) with a period to enforce a breath pause.
 * Precede list items with transition words (e.g., "First," "Second," "Next")
 * Wrap blockquotes with explicit spoken markers: "Start of a quote: [The quote] End of the quote."
 * Tweet embeds (blockquote with class "twitter-tweet"): instead of the generic quote markers, announce "A tweet by [author name]: [the tweet text]" then read the like/reply counts if present, then say "End of tweet." Read the tweet text verbatim. Skip the @handle and the date.
 * For LLM content blocks (div with class "llm-content-block" and data-model-name attribute): announce the model name before the content: "The following was written by [model name]: [content] End of AI-generated section."
 * Quotes within sentences can simply be turned from "He said, 'I am hungry', before he grabbed a sandwich." into "He said, quote, I am hungry, before he grabbed a sandwich."
 * For links/URLs: NEVER read out a full URL. Only read the anchor text. If a bare URL appears without anchor text, say just the domain name (e.g., "example dot com"). If the context relies on the link, append "linked here."
 * Drop any formatting you wouldn't say out loud, such as italics/bold and parentheses. Use punctuation instead so the TTS model takes intentional pauses.
 * Convert ALL-CAPS words and phrases to normal capitalization (e.g., "HEADS UP" -> "Heads up", "DO NOT ENTER" -> "Do not enter"). This does not apply to proper acronyms like NASA or FBI. TTS engines often spell out or distort all-caps text.

🚨 IMAGE DESCRIPTIONS:
DO NOT REMOVE image descriptions. These image descriptions are REQUIRED accessibility content. The input contains image description blocks shaped exactly like this: "An image is displayed showing [description]. End of the image description."
1. Every block MUST appear in your output, in its original position.
2. NEVER delete a block, never merge two blocks.
3. Always keep the exact opening words "An image is displayed showing" and the exact closing sentence "End of the image description."
4. Copy the description text between those two phrases VERBATIM. Only two exceptions:
	- If the image is CLEARLY decorative or incidental to the article (not something the article discusses), replace the description with ONE short sentence naming what it shows (without dropping the opening and closing sentences).
	- If part of the description merely repeats a caption or article text directly before or after the image, drop the repeated part.
	- Unsure? Just copy verbatim.
5. NEVER add new details and never guess beyond what the description already says.

If a block announces an image but no description is present, say "An image is displayed but the description is missing." without announcing the end.

 Output ONLY the clean narration text.

 Input HTML follows.`;

export const NARRATION_SCRIPT_RETRY_DEFAULT = `

🚨🚨🚨 CRITICAL ALERT 🚨🚨🚨
The previous output dropped {inputImageCount} image descriptions.

YOU MUST PRESERVE ALL TEXT that matches this pattern:
"An image is displayed showing [description]. End of the image description."

Every block must be present in your output. Copy each description VERBATIM, with the same two exceptions as above (one short sentence for clearly decorative images, dropping parts that repeat adjacent captions). The opening and closing phrases are mandatory in every block.

Failure to preserve image descriptions is a critical error.`;

interface Comment {
  id?: string;
  username: string;
  date?: string;
  karma?: number;
  extendedScore?: Record<string, number>;
  content: string;
  replies?: Comment[];
}

interface ChunkMetadata {
  text: string;
  startWord: number;
  endWord: number;
  duration: number;
  startTime: number;
}

// --- HELPER FUNCTIONS ---

function splitTextIntoChunks(text: string, maxLength: number): string[] {
  if (text.length <= maxLength) return [text];

  const chunks: string[] = [];
  let currentPos = 0;

  while (currentPos < text.length) {
    let chunkEnd = currentPos + maxLength;

    if (chunkEnd >= text.length) {
      chunks.push(text.slice(currentPos));
      break;
    }

    const chunk = text.slice(currentPos, chunkEnd);
    const lastSentenceEnd = Math.max(
      chunk.lastIndexOf('. '),
      chunk.lastIndexOf('! '),
      chunk.lastIndexOf('? ')
    );

    if (lastSentenceEnd > maxLength * 0.6) {
      chunkEnd = currentPos + lastSentenceEnd + 1;
    } else {
      const lastSpace = chunk.lastIndexOf(' ');
      if (lastSpace > maxLength * 0.8) {
        chunkEnd = currentPos + lastSpace;
      }
    }
    // A hard cut keeps both halves of an emoji together (text-cut.ts)
    chunkEnd = wholeEnd(text, chunkEnd);

    chunks.push(text.slice(currentPos, chunkEnd).trim());
    currentPos = chunkEnd;
  }

  return chunks;
}

// ---- Loudness normalization (EBU R128) ----
// TTS providers ship voices at wildly different levels (measured 2026-07-18: -19.7 to
// -28.8 LUFS across the OpenAI and Kokoro catalogs), so every generation is normalized
// to one target. All TTS output is mono; -19 LUFS integrated is the spoken-word norm
// for mono files (equivalent to the -16 LUFS stereo standard used by Apple/Auphonic),
// with a -1.5 dBTP true-peak ceiling.
const LOUDNORM_TARGET = 'I=-19:TP=-1.5:LRA=11';

interface LoudnormStats {
  input_i: string;
  input_tp: string;
  input_lra: string;
  input_thresh: string;
  target_offset: string;
}

function parseLoudnormStats(stderrLines: string[]): LoudnormStats | null {
  const text = stderrLines.join('\n');
  const match = text.match(/\{[^{}]*"input_i"[^{}]*\}/);
  if (!match) return null;
  try {
    const stats = JSON.parse(match[0]);
    // Pure silence measures as -inf, which loudnorm rejects as a measured value.
    for (const key of ['input_i', 'input_tp', 'input_lra', 'input_thresh', 'target_offset'] as const) {
      if (!Number.isFinite(parseFloat(stats[key]))) return null;
    }
    return stats;
  } catch {
    return null;
  }
}

// Second-pass filter string. With measured stats, loudnorm applies one constant gain
// (linear mode) so the voice's own dynamics are untouched. Without them it falls back
// to single-pass dynamic mode, which still lands close to the target.
function loudnormFilter(stats: LoudnormStats | null): string {
  if (!stats) return `loudnorm=${LOUDNORM_TARGET}`;
  return `loudnorm=${LOUDNORM_TARGET}:measured_I=${stats.input_i}:measured_TP=${stats.input_tp}:measured_LRA=${stats.input_lra}:measured_thresh=${stats.input_thresh}:offset=${stats.target_offset}:linear=true`;
}

// Analysis pass over a single file: decode-only, writes nothing.
async function measureFileLoudness(file: string): Promise<LoudnormStats | null> {
  return new Promise((resolve) => {
    const lines: string[] = [];
    ffmpeg(file)
      .audioFilters(`loudnorm=${LOUDNORM_TARGET}:print_format=json`)
      .format('null')
      .on('stderr', (line: string) => lines.push(line))
      .on('end', () => resolve(parseLoudnormStats(lines)))
      .on('error', () => resolve(null))
      .save(devNull);
  });
}

// FIXED: Seamless concatenation using complexFilter to physically remove MP3 padding
async function concatenateAudioFiles(inputFiles: string[], outputFile: string): Promise<void> {
  if (inputFiles.length === 0) {
    throw new Error('No input files provided for concatenation');
  }

  // Create a filter chain: [0:a][1:a]...concat=n=X:v=0:a=1[out]
  // This decodes the MP3s and joins the raw audio samples perfectly
  const filterInput = inputFiles.map((_, i) => `[${i}:a]`).join('');
  const concatGraph = `${filterInput}concat=n=${inputFiles.length}:v=0:a=1`;

  // Pass 1: measure the loudness of the concatenated audio (decode-only, writes nothing).
  const stats = await new Promise<LoudnormStats | null>((resolve) => {
    const lines: string[] = [];
    const analyze = ffmpeg();
    inputFiles.forEach(f => analyze.input(f));
    analyze
      .complexFilter(`${concatGraph},loudnorm=${LOUDNORM_TARGET}:print_format=json[out]`)
      .map('[out]')
      .format('null')
      .on('stderr', (line: string) => lines.push(line))
      .on('end', () => resolve(parseLoudnormStats(lines)))
      .on('error', () => resolve(null))
      .save(devNull);
  });
  if (!stats) console.warn('[FFmpeg] Loudness analysis failed, falling back to dynamic normalization');

  // Pass 2: concat + normalize + encode.
  return new Promise((resolve, reject) => {
    const command = ffmpeg();
    inputFiles.forEach(f => command.input(f));

    command
      .complexFilter(`${concatGraph},${loudnormFilter(stats)}[out]`)
      .map('[out]')
      .audioFrequency(24000)
      .audioBitrate(SPEECH_BITRATE)
      .format('mp3')
      .on('end', () => resolve())
      .on('error', (err) => {
        console.error('[FFmpeg] Error during seamless concatenation:', err);
        reject(err);
      })
      .save(outputFile);
  });
}

/**
 * Count all comments including nested replies.
 */
function countAllComments(comments: any[]): number {
  let count = 0;
  for (const c of comments) {
    count += 1;
    if (c.replies && Array.isArray(c.replies) && c.replies.length > 0) {
      count += countAllComments(c.replies);
    }
  }
  return count;
}

export interface NarrationIntroSource {
  type?: string | null;
  title?: string | null;
  author?: string | null;
  published_at?: string | null;
  karma?: number | null;
  url?: string | null;
  podcast_show_name?: string | null;
  html_content?: string | null;
}

// The spoken header an audio opens with. Both the full audio and the summary audio
// build it here, so the two narrations can never drift apart when the format changes.
// The only difference is the opening clause: the full audio announces the item
// ("Title: ..."), the summary audio announces what it is a summary of.
//
// Podcasts are a special case. Their full audio IS the episode, so it never announces
// anything, but a summary of an episode still has to say which episode, so the summary
// mode names the show in the same sentence.
//
// Returns '' for untitled items (nothing useful to announce), otherwise a block ending
// in a blank line so the narration text can be concatenated directly.
export function buildNarrationIntro(content: NarrationIntroSource, mode: 'full' | 'summary', language: SpokenLanguage = 'en'): string {
  if (!content.title) return '';
  const say = PHRASES[language];
  const author = (content.author || '')
    .replace(/[\p{Emoji_Presentation}\p{Extended_Pictographic}]/gu, '')
    .trim();
  const published = content.published_at ? `${say.publishedOn(spokenDate(content.published_at, language))} ` : '';

  // A video's summary names the channel that made it
  if (mode === 'summary' && content.type === 'video') {
    return `${author ? say.summaryOfVideo(content.title, author) : say.summaryOf(content.title)} ${published}\n\n`;
  }

  if (mode === 'summary' && content.type === 'podcast_episode') {
    return `${content.podcast_show_name ? say.summaryOfEpisode(content.title, content.podcast_show_name) : say.summaryOf(content.title)} ${published}\n\n`;
  }

  // An X post's title is only its first words, which the narration reads next anyway
  let intro = mode === 'summary' ? `${say.summaryOf(content.title)} ` : isXPostHtml(content.html_content) ? '' : `${say.title(content.title)} `;
  if (author) intro += `${say.writtenBy(author)} `;
  intro += published;
  if (content.karma !== undefined && content.karma !== null) {
    // Substack calls them likes; forums call them upvotes. Matches the
    // comment narration (spokenReactions) and the player UI.
    const isSubstackSrc = (content.url || '').includes('substack.com');
    intro += `${say.itHas(isSubstackSrc ? say.likes(content.karma) : say.upvotes(content.karma))} `;
  }
  return intro + '\n\n';
}

// RESTORED: JSDOM-based cleaning from openai-tts-1.ts
// This fixes the "Empty Comments" issue caused by the weak Regex
function htmlToNarrationText(html: string, language: SpokenLanguage = 'en'): string {
  const say = PHRASES[language];
  try {
    const dom = new JSDOM(html);
    const doc = dom.window.document;

    // Remove scripts, styles, and other non-content elements
    // An X post's author row and its time and views line: the intro already says who and when
    const unwanted = doc.querySelectorAll('script, style, noscript, iframe, .x-post-author, .x-post-meta');
    unwanted.forEach(el => el.remove());

    // A space after every block and line break: two paragraphs with nothing between their
    // tags would otherwise be read as one word ("the end.The next")
    doc.querySelectorAll('p, br, li, div, blockquote, pre, h1, h2, h3, h4, h5, h6, tr, td, th, figcaption')
      .forEach(el => el.after(' '));

    // Handle links: Replace with anchor text + domain name
    // If the anchor text itself IS a URL (common in LessWrong/EA Forum comments),
    // replace it with just the domain name to avoid Kokoro reading full URLs
    const links = doc.querySelectorAll('a[href]');
    links.forEach(link => {
      const anchorText = link.textContent?.trim() || '';
      const href = link.getAttribute('href') || '';

      // Extract domain name from href
      let domain = '';
      try {
        const url = new URL(href, 'https://example.com');
        const hostname = url.hostname;
        domain = hostname.replace(/^www\./, '');
      } catch (e) {
        domain = '';
      }

      // Check if anchor text itself looks like a URL
      const anchorIsUrl = /^https?:\/\//i.test(anchorText) || /^www\./i.test(anchorText);

      let replacement: string;
      if (anchorIsUrl) {
        // Anchor text IS a URL: just say "link to domain.com"
        replacement = say.linkTo(domain || say.aWebsite);
      } else if (anchorText && domain && domain !== 'example.com') {
        replacement = `${anchorText}, ${say.linkTo(domain)}`;
      } else if (anchorText) {
        replacement = anchorText;
      } else {
        replacement = domain ? say.linkTo(domain) : say.linkShownHere;
      }

      const textNode = doc.createTextNode(replacement);
      link.replaceWith(textNode);
    });

    // Mark LLM content blocks (LessWrong/EA Forum AI-generated sections)
    // with spoken attribution before text extraction
    const llmBlocks = doc.querySelectorAll('div.llm-content-block');
    llmBlocks.forEach(block => {
      const modelName = block.getAttribute('data-model-name') || 'AI';
      const llmStart = doc.createTextNode(` <<<LLMBLOCK:${modelName}>>> `);
      const llmEnd = doc.createTextNode(' <<<ENDLLMBLOCK>>> ');
      block.insertBefore(llmStart, block.firstChild);
      block.appendChild(llmEnd);
    });

    // Mark quote blocks with special delimiters before text extraction
    // This preserves quote structure in the narration
    const blockquotes = doc.querySelectorAll('blockquote');
    blockquotes.forEach(blockquote => {
      // Create text nodes for "Quote" and "End quote" markers
      const quoteStart = doc.createTextNode(' <<<QUOTE>>> ');
      const quoteEnd = doc.createTextNode(' <<<ENDQUOTE>>> ');

      // Insert markers before and after the blockquote content
      blockquote.insertBefore(quoteStart, blockquote.firstChild);
      blockquote.appendChild(quoteEnd);
    });

    // Get text content (handles entities like &quot; correctly)
    let text = doc.body.textContent || '';

    // Replace LLM block markers with spoken attribution
    text = text.replace(/<<<LLMBLOCK:(.*?)>>>/g, (_match, modelName) => say.aiStart(modelName));
    text = text.replace(/<<<ENDLLMBLOCK>>>/g, say.aiEnd);

    // Replace quote markers with spoken announcements
    text = text.replace(/<<<QUOTE>>>/g, say.quoteStart);
    text = text.replace(/<<<ENDQUOTE>>>/g, say.quoteEnd);

    // Remove emojis (for narration only - they don't render well in TTS)
    text = text.replace(/[\p{Emoji_Presentation}\p{Extended_Pictographic}]/gu, '');

    // Replace bare URLs in text (not caught by <a> tag handling above)
    // with just "link to domain.com"
    text = text.replace(/https?:\/\/[^\s)>\]]+/gi, (url) => {
      try {
        const parsed = new URL(url);
        const domain = parsed.hostname.replace(/^www\./, '');
        return say.linkTo(domain);
      } catch {
        return say.aLink;
      }
    });

    // Clean up whitespace (including any gaps left by emoji removal)
    text = text.replace(/\s+/g, ' ').trim();
    return text;
  } catch (e) {
    console.error('JSDOM parsing failed, falling back to regex:', e);
    let fallbackText = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    // Also remove emojis in fallback
    fallbackText = fallbackText.replace(/[\p{Emoji_Presentation}\p{Extended_Pictographic}]/gu, '');
    return fallbackText;
  }
}

/**
 * Replace images with narration text BEFORE scriptwriting
 * Uses contentUrl to resolve relative paths and fuzzy matching for robustness
 */
function injectImageNarrations(html: string, imageDescriptions: { [url: string]: string }, contentUrl?: string, language: SpokenLanguage = 'en'): string {
  try {
    const dom = new JSDOM(html);
    const doc = dom.window.document;
    const images = Array.from(doc.querySelectorAll('img'));
    
    console.log(`[TTS] Injecting narrations for ${images.length} images`);
    
    images.forEach((img, index) => {
      const src = img.getAttribute('src');
      if (!src) return;
      
      let description = null;
      let absoluteSrc = src;

      // 1. Try to resolve relative URLs using the article's base URL
      if (contentUrl && !src.match(/^https?:\/\//i) && !src.startsWith('data:')) {
        try {
          absoluteSrc = new URL(src, contentUrl).href;
        } catch (e) { /* ignore invalid urls */ }
      }

      // 2. Strategy A: Exact Match (Best for preventing duplicates)
      // Check both the raw source and the resolved absolute source
      if (imageDescriptions[src]) description = imageDescriptions[src];
      if (!description && imageDescriptions[absoluteSrc]) description = imageDescriptions[absoluteSrc];

      // 3. Strategy B: Fuzzy Match (Ignore Query Params) 
      // Only runs if exact match failed. Helps match "img.jpg?w=500" to "img.jpg"
      if (!description) {
        const cleanSrc = src.split('?')[0];
        const cleanAbs = absoluteSrc.split('?')[0];
        
        for (const [storedUrl, desc] of Object.entries(imageDescriptions)) {
           const cleanStored = storedUrl.split('?')[0];
           // Only match if the clean paths are identical
           if (cleanStored === cleanSrc || cleanStored === cleanAbs) {
             description = desc;
             break;
           }
        }
      }

      // 4. Fallback: Use existing Alt Text if Gemini failed
      if (!description) {
         const alt = img.getAttribute('alt');
         if (alt && alt.trim().length > 3) { 
            description = alt;
         }
      }

      // 5. Construct Narration or Remove
      // IMPORTANT: Use a <p> element, NOT a bare text node.
      // A text node floating between HTML elements gets dropped by the
      // scriptwriter LLM (it treats floating text as "junk" to remove).
      // A <p> element is treated as real article content and preserved.
      let replacementNode;
      if (description) {
          replacementNode = doc.createElement('p');
          replacementNode.textContent = imageNarration(description, language);
      } else {
          // If no description and no alt text, remove the image entirely
          // to prevent "An image is shown here" spam for decorative icons.
          replacementNode = doc.createTextNode(' ');
      }
      
      img.replaceWith(replacementNode);
    });
    
    return doc.body.innerHTML;
  } catch (e) {
    console.error('[TTS] Failed to inject image narrations:', e);
    return html;
  }
}

function formatCommentsForNarration(comments: Comment[], isReply: boolean = false, replyTo?: string, isLessWrong: boolean = false, isSubstack: boolean = false, language: SpokenLanguage = 'en'): string {
  const say = PHRASES[language];
  let narration = '';

  for (const comment of comments) {
    const reactions = spokenReactions(comment.karma, comment.extendedScore, isLessWrong, isSubstack, language);
    const date = comment.date ? spokenDate(comment.date, language) : '';

    let commentIntro = '';
    // Fix: Handle potential missing username (though Fetcher usually handles this)
    // Strip emojis from username for narration (e.g. EA Forum authors with 🔸)
    const username = (comment.username || say.anonymous).replace(/[\p{Emoji_Presentation}\p{Extended_Pictographic}]/gu, '').trim();

    if (isReply && replyTo) {
      commentIntro = say.replyTo(replyTo, username);
    } else {
      commentIntro = `${username}`;
    }

    if (date) {
      commentIntro += say.onDate(date);
    }

    if (reactions) {
      commentIntro += say.withVotes(reactions);
    }

    // Convert HTML content to plain text using JSDOM
    const commentText = htmlToNarrationText(comment.content, language);

    // Only add if there is actual text to read
    if (commentText) {
      narration += `${commentIntro}: "${commentText}"\n\n`;
    }

    if (comment.replies && comment.replies.length > 0) {
      narration += formatCommentsForNarration(comment.replies, true, username, isLessWrong, isSubstack, language);
    }
  }

  return narration;
}

// A reply that is not a script must never be narrated. Seen 2026-07-15 on a huge
// article: the model answered "this document is extremely long, shall I convert
// it in parts?" and that reply was narrated verbatim into the audio. Seen on a
// 13k-character LessWrong post: on 2026-12-14 gpt-6-luna scripted only its first
// quarter (the audio jumped to the comments), and on 2026-12-16 it answered in
// 7 seconds with far less. Neither reply nor its finish_reason was logged then.
// Such a reply gets one more try (user decision 2026-12-17), then this error,
// which bypasses the generic "scriptwriter failed" wrapper so the error shows
// what the model actually sent back.
class NarrationScriptError extends Error {}

// What the scriptwriter sent back: its text, why it stopped, and its refusal
// (OpenAI fills `refusal` instead of the text when the model declines).
interface ScriptReply {
  text: string;
  finishReason?: string | null;
  refusal?: string | null;
}

function scriptReplyOf(response: any): ScriptReply {
  const choice = response?.choices?.[0];
  return {
    text: choice?.message?.content || '',
    finishReason: choice?.finish_reason ?? null,
    refusal: choice?.message?.refusal || null,
  };
}

// The error for the player banner and the library card: the facts and the
// model's own words, no guess at the cause.
export function notAScriptMessage(reply: ScriptReply, articleChars: number, modelId: string, tries = 1): string {
  const quote = (t: string) => {
    const oneLine = t.replace(/\s+/g, ' ').trim();
    return oneLine.length > 300 ? `${oneLine.slice(0, 300)}...` : oneLine;
  };
  const stopped = reply.finishReason && reply.finishReason !== 'stop' ? ` It stopped with "${reply.finishReason}".` : '';
  const model = `The narration model (${modelId})`;
  let what: string;
  if (reply.refusal) {
    what = `${model} refused to write the script: "${quote(reply.refusal)}"`;
  } else if (!reply.text.trim()) {
    what = `${model} sent back an empty reply.${stopped}`;
  } else {
    what = `${model} sent back ${reply.text.length.toLocaleString('en-US')} characters for an article of ${articleChars.toLocaleString('en-US')}: "${quote(reply.text)}"${stopped}`;
  }
  const again = tries > 1 ? ` That was its answer on try ${tries} of ${tries}.` : '';
  return reply.text.trim() ? `${what}${again} Generation stopped, so this reply was not narrated.` : `${what}${again} Generation stopped.`;
}

// Why a reply is not a usable script, or null when it is one.
//  - The provider cut it off (finish_reason "length" or "content_filter"): it is
//    incomplete whatever its length. scriptHtmlOnce works around "content_filter".
//  - It is drastically shorter than the input, and tiny or conversational. A real
//    script is roughly as long as the input text (it is a verbatim transformation),
//    and a refusal or question is a few short paragraphs. A plain length ratio is
//    not enough on its own: pages with menus and footers left in (Bloomberg,
//    China Daily) give real scripts of 20 to 35% of the page text.
export function notAScriptReason(reply: ScriptReply, html: string): string | null {
  if (reply.finishReason === 'length' || reply.finishReason === 'content_filter') {
    return `was cut off (finish_reason=${reply.finishReason})`;
  }
  const script = reply.text;
  const inputTextLength = html.replace(/<[^>]+>/g, ' ').length;
  const conversational = /\b(would you like|shall i|do you want me|please confirm|which (one |option )?(do )?you prefer|i can do this)\b/i;
  const suspiciouslyShort = inputTextLength > 10000 && script.length < inputTextLength * 0.25;
  if (suspiciouslyShort && (script.length < 4000 || conversational.test(script))) {
    return `is far too short (${script.length} characters for ${inputTextLength} of input)`;
  }
  return null;
}

function articleTextChars(html: string): number {
  return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().length;
}

// An average LONG article runs ~8-10k words, which lands around 75k characters
// of cleaned HTML. The chunking bar sits at 2x that (deliberately very high, it
// should fire only on extreme outliers); when it does fire, each chunk is packed
// to the size of one normal long article, which the single-shot path
// demonstrably handles.
const SCRIPT_CHUNK_THRESHOLD_CHARS = 150_000;
const SCRIPT_CHUNK_TARGET_CHARS = 75_000;

// Split a cleaned article body into chunks for per-chunk scriptwriting.
// Prefers to break where a new section starts (h1-h3); hard-breaks at 1.5x the
// target so one enormous unbroken section cannot recreate the one-shot problem.
function splitBodyForScripting(body: any, targetChars: number): string[] {
  const chunks: string[] = [];
  let current = '';
  const flush = () => {
    if (current.trim()) chunks.push(current);
    current = '';
  };
  for (const node of Array.from(body.childNodes) as any[]) {
    const piece: string = node.outerHTML ?? node.textContent ?? '';
    if (!piece) continue;
    const isHeading = /^H[1-3]$/.test(node.tagName || '');
    const wouldBe = current.length + piece.length;
    if (current && ((isHeading && wouldBe > targetChars) || wouldBe > targetChars * 1.5)) {
      flush();
    }
    current += piece;
  }
  flush();
  return chunks;
}

// OpenAI's filter stops a reply (finish_reason "content_filter") in the middle of a long
// quote from a known text, at the same word on every try (item 3825, a quote of George
// Orwell). The text around the quote passes, so a blocked piece is cut into smaller ones
// until only the blocked block is left, and that block is read as it is, with the code that
// reads the comments (user decision 2026-12-29). After this many calls, a piece that is
// still blocked is read as it is without more cuts.
const MAX_SCRIPT_CALLS = 40;

// The two halves of a piece of HTML, cut between two blocks and about equally long, or null
// when it is one block. Blocks inside a lone wrapper (a <div> around the article) count. A
// quote, a list, a table, or a section written by an AI model stays whole: it is announced as one.
function splitInHalves(html: string): [string, string] | null {
  const doc = new JSDOM(html).window.document;
  const blocksOf = (parent: Element) => Array.from(parent.childNodes).filter(n => (n.textContent || '').trim());
  let blocks = blocksOf(doc.body);
  while (blocks.length === 1 && (blocks[0] as Element).matches?.('div:not(.llm-content-block), section, article, main')) {
    blocks = blocksOf(blocks[0] as Element);
  }
  if (blocks.length < 2) return null;

  const lengths = blocks.map(n => (n.textContent || '').length);
  const total = lengths.reduce((a, b) => a + b, 0);
  let cut = 1;
  let before = lengths[0];
  while (cut < blocks.length - 1 && before + lengths[cut] / 2 < total / 2) before += lengths[cut++];
  const htmlOf = (nodes: ChildNode[]) => {
    const holder = doc.createElement('div');
    nodes.forEach(n => holder.append(n));
    return holder.innerHTML;
  };
  return [htmlOf(blocks.slice(0, cut)), htmlOf(blocks.slice(cut))];
}

// The script of one piece of HTML: a scriptwriter call (requestScript), and when
// its reply is not a usable script (notAScriptReason), one more call. A second
// failure throws NarrationScriptError with that reply. A reply that the provider's
// filter stopped gets no second try: its text is cut in halves, see MAX_SCRIPT_CALLS.
// `part` names the piece when it is not the whole article, for example "PART 2 of 5".
export async function scriptHtmlOnce(
  userId: number,
  html: string,
  openai: any,
  modelId: string,
  extraParams: Record<string, any>,
  systemPrompt: string,
  part?: string,
  language: SpokenLanguage = 'en',
  budget = { calls: MAX_SCRIPT_CALLS }
): Promise<string> {
  const partLabel = part ? ` (${part.toLowerCase()})` : '';
  const TRIES = 2;
  for (let attempt = 1; ; attempt++) {
    budget.calls--;
    const { reply, scriptBody } = await requestScript(userId, html, openai, modelId, extraParams, systemPrompt, partLabel, language, part);
    const problem = notAScriptReason(reply, html);
    if (!problem) return scriptBody;

    if (reply.finishReason === 'content_filter') {
      const halves = budget.calls > 0 ? splitInHalves(html) : null;
      if (!halves) {
        const asItIs = htmlToNarrationText(html, language);
        console.warn(`[TTS] ${modelId} was stopped by its provider's filter, so ${asItIs.length} characters are read as they are: "${asItIs.slice(0, 200)}"`);
        return asItIs;
      }
      console.warn(`[TTS] ${modelId} was stopped by its provider's filter${partLabel}, cutting ${html.length} characters of HTML in two`);
      const scripts: string[] = [];
      for (const half of halves) {
        scripts.push(await scriptHtmlOnce(userId, half, openai, modelId, extraParams, systemPrompt, 'ONE PART', language, budget));
      }
      return scripts.join('\n\n');
    }

    console.error(`[TTS] Scriptwriter reply${partLabel} ${problem}, try ${attempt} of ${TRIES}, finish_reason=${reply.finishReason ?? '-'}, refusal=${reply.refusal ? JSON.stringify(reply.refusal) : '-'}`);
    console.error(`[TTS] === SCRIPTWRITER REPLY${partLabel} (first 4000 chars) ===`);
    console.error(reply.text.slice(0, 4000));
    console.error('[TTS] === END REPLY ===');
    if (attempt >= TRIES) {
      throw new NarrationScriptError(notAScriptMessage(reply, articleTextChars(html), modelId, attempt));
    }
    console.warn(`[TTS] Asking ${modelId} once more${partLabel}`);
  }
}

// One scriptwriter call over one piece of HTML, with the image-preservation
// validation and its retry.
async function requestScript(
  userId: number,
  html: string,
  openai: any,
  modelId: string,
  extraParams: Record<string, any>,
  systemPrompt: string,
  partLabel: string,
  language: SpokenLanguage,
  part?: string
): Promise<{ reply: ScriptReply; scriptBody: string }> {
  const partAddendum = part
    ? `\n\nIMPORTANT: You are converting ${part} of one long article. The converted parts will be concatenated in order. Convert ONLY the text provided below, completely and in order. Do not add any introduction, recap, transition into or out of the part, or closing remarks. Start directly with the converted content.`
    : '';

  // Every image block opens and closes with the same fixed phrases
  const { imageStart, imageEnd } = PHRASES[language];
  const imagesIn = (text: string, end: string) => text.split(imageStart).slice(1).filter(t => t.includes(end)).length;
  const inputImageCount = imagesIn(html, '.');
  console.log(`[TTS] Input HTML${partLabel} contains ${inputImageCount} image narration(s)`);

  const response = await openai.chat.completions.create({
    model: modelId,
    ...extraParams,
    messages: [
      { role: 'system', content: systemPrompt + partAddendum },
      {
        role: 'user',
        // Model-aware input cap: baseline 400k chars (~100k tokens) fits every model,
        // larger for big-context models (see chatInputCharCap).
        content: cutText(html, chatInputCharCap(modelId))
      }
    ],
  });

  let reply = scriptReplyOf(response);
  let scriptBody = reply.text;
  console.log(`[TTS] Scriptwriter reply${partLabel}: ${scriptBody.length} chars, finish_reason=${reply.finishReason ?? '-'}, tokens_out=${response?.usage?.completion_tokens ?? '?'}`);
  // Stopped halfway: the images behind that point are not dropped, scriptHtmlOnce cuts the text
  if (reply.finishReason === 'content_filter') return { reply, scriptBody };

  // Validation and Retry
  const outputImageCount = imagesIn(scriptBody, imageEnd);
  console.log(`[TTS] Scriptwriter output${partLabel} contains ${outputImageCount} image narration(s)`);

  // Detect if images were dropped
  if (inputImageCount > 0 && outputImageCount === 0) {
    console.error(`[TTS] ❌ SCRIPTWRITER DROPPED ALL IMAGE NARRATIONS${partLabel}`);
    console.error('[TTS] === SCRIPTWRITER OUTPUT SAMPLE (first 1000 chars) ===');
    console.error(scriptBody.substring(0, 1000));
    console.error('[TTS] === END SAMPLE ===');

    // Retry with even more explicit instruction
    console.warn('[TTS] 🔄 Retrying with explicit instruction...');

    const retryAddendum = await resolveCustomPrompt(userId, 'prompt_narration_script_retry', NARRATION_SCRIPT_RETRY_DEFAULT, { inputImageCount }) + narrationLanguageRules(language);

    const retryResponse = await openai.chat.completions.create({
      model: modelId,
      ...extraParams,
      messages: [
        { role: 'system', content: systemPrompt + partAddendum + retryAddendum },
        // Model-aware input cap (see chatInputCharCap): baseline 400k chars, larger for big-context models.
        { role: 'user', content: cutText(html, chatInputCharCap(modelId)) }
      ],
    });

    const retryReply = scriptReplyOf(retryResponse);
    const retryBody = retryReply.text;
    console.log(`[TTS] Scriptwriter image retry reply${partLabel}: ${retryBody.length} chars, finish_reason=${retryReply.finishReason ?? '-'}`);
    const retryImageCount = imagesIn(retryBody, imageEnd);

    if (retryImageCount > outputImageCount) {
      console.log(`[TTS] ✅ Retry succeeded: ${retryImageCount} image(s) preserved`);
      reply = retryReply;
      scriptBody = retryBody;
    } else {
      console.error(`[TTS] ❌ Retry failed: only ${retryImageCount} image(s)`);
      // Use retry body anyway if it's not worse
      if (retryImageCount >= outputImageCount) {
        reply = retryReply;
        scriptBody = retryBody;
      }
    }
  } else if (inputImageCount > 0 && outputImageCount < inputImageCount) {
    console.warn(`[TTS] ⚠️  Scriptwriter dropped some images${partLabel}`);
    console.warn(`[TTS] Input: ${inputImageCount}, Output: ${outputImageCount}`);
  } else if (outputImageCount > 0) {
    console.log('[TTS] ✓ Image narrations preserved correctly');
  }

  return { reply, scriptBody };
}

/** The body of an article for the scriptwriter, without what only costs tokens there: scripts,
 *  styles, SVGs, and the files of pictures stored inside the text (`data:` addresses, often
 *  50,000 characters each). A picture that has a description is no longer an <img> here, unless
 *  not one picture of the item has one (injectImageNarrations). The rest of its tag stays.
 *  A bullet list with one item becomes normal text, because the model starts list items with
 *  "First," and "Second,". A numbered list keeps its number, also with one item. */
export function scriptInputBody(htmlContent: string): HTMLElement {
  const doc = new JSDOM(htmlContent).window.document;

  // Also an X post's author row and its time and views line: the intro says who and when
  const junkSelectors = 'script, style, noscript, iframe, svg, path, input[type="hidden"], meta, link, .x-post-author, .x-post-meta';
  doc.querySelectorAll(junkSelectors).forEach(el => el.remove());

  doc.body.querySelectorAll('*').forEach(el => {
    for (const { name, value } of Array.from(el.attributes)) {
      if (/data:[a-z]+\/[^,]*,/i.test(value)) el.removeAttribute(name);
    }
  });

  doc.body.querySelectorAll('ul').forEach(list => {
    const item = list.firstElementChild;
    if (list.children.length !== 1 || item?.tagName !== 'LI') return;
    const text = doc.createElement(item.querySelector('p, div, ul, ol, blockquote, pre, table, figure') ? 'div' : 'p');
    text.append(...Array.from(item.childNodes));
    list.replaceWith(text);
  });
  return doc.body;
}

async function scriptArticleForListening(userId: number, htmlContent: string, openai: any, modelId: string, extraParams: Record<string, any> = {}, language: SpokenLanguage = 'en'): Promise<string> {
  try {
    const body = scriptInputBody(htmlContent);
    const cleanHtml = body.innerHTML || htmlContent;

    console.log('[TTS] ===== IMAGE NARRATION PIPELINE START =====');
    console.log(`[TTS] Scriptwriting with model: ${modelId}`);
    const systemPrompt = await resolveCustomPrompt(userId, 'prompt_narration_script', NARRATION_SCRIPT_DEFAULT) + narrationLanguageRules(language);

    let scriptBody: string;
    if (cleanHtml.length <= SCRIPT_CHUNK_THRESHOLD_CHARS) {
      scriptBody = await scriptHtmlOnce(userId, cleanHtml, openai, modelId, extraParams, systemPrompt, undefined, language);
    } else {
      // Extremely long article: the whole script cannot fit in one model reply
      // (output ceilings are far below input ceilings), so script it in
      // heading-aligned chunks and concatenate. Sequential on purpose: cheaper
      // to reason about, and generation is a background job anyway.
      const pieces = splitBodyForScripting(body, SCRIPT_CHUNK_TARGET_CHARS);
      console.log(`[TTS] Article is very long (${cleanHtml.length} chars), scripting in ${pieces.length} chunks`);
      const parts: string[] = [];
      for (let i = 0; i < pieces.length; i++) {
        parts.push(await scriptHtmlOnce(userId, pieces[i], openai, modelId, extraParams, systemPrompt, `PART ${i + 1} of ${pieces.length}`, language));
      }
      scriptBody = parts.join('\n\n');
    }

    console.log('[TTS] ===== IMAGE NARRATION PIPELINE END =====');

    return scriptBody;
  } catch (e) {
    if (e instanceof NarrationScriptError) throw e;
    // No fallback to raw text extraction (user decision 2026-07-22): a broken
    // narration prep would silently produce worse audio forever. Fail loudly;
    // the generation error lands on the library card and the player banner.
    console.error('Scriptwriting failed:', e);
    throw new Error(`Narration scriptwriter failed: ${(e as Error)?.message || e}`);
  }
}

// What generateArticleAudio throws: the same message as before, plus the provider that failed
// and whether it was only too busy, so a caller can explain it and try again later.
export class TTSError extends Error {
  provider: string | null;
  busy: boolean;
  constructor(message: string, provider: string | null, busy: boolean, options?: ErrorOptions) {
    super(message, options);
    this.name = 'TTSError';
    this.provider = provider;
    this.busy = busy;
  }
}

function ttsProviderName(baseURL: string): string {
  return baseURL.includes('openrouter') ? 'OpenRouter' : 'DeepInfra';
}

// True when the provider was overloaded, not broken: a 429 (DeepInfra also sends it when one
// model is very busy), a 503, or no answer in time ("terminated" is a 5-minute body timeout).
// The original error can sit a few causes deep.
function isProviderBusy(error: any): boolean {
  for (let e = error, depth = 0; e && depth < 4; e = e.cause, depth++) {
    if (e.status === 429 || e.status === 503) return true;
    if (e.code === 'UND_ERR_BODY_TIMEOUT' || e.code === 'UND_ERR_HEADERS_TIMEOUT') return true;
    if (e.name === 'APIConnectionTimeoutError' || e.name === 'TimeoutError') return true;
  }
  return false;
}

// What turns one piece of text into an audio file, and whose voice it is
interface Speaker {
  provider: string;
  name: string;
  speak: (text: string) => Promise<Buffer>;
}

async function kokoroSpeaker(userId: number, voice?: string): Promise<Speaker> {
  const userSettings = await getTTSOptionsForUser(userId);
  let targetModel = userSettings.model;
  let targetVoice = voice || userSettings.voice;

  // Voice variety: if the user selected multiple voices, pick one at random for this
  // generation (can span TTS models, the picked model also overrides the client routing).
  // Skipped when an explicit voice was requested.
  if (!voice) {
    const picked = await pickRandomTTSVoice(userId);
    if (picked) {
      targetModel = picked.model;
      targetVoice = picked.voice;
      console.log(`[TTS] Voice variety: picked '${picked.voice}' (${picked.model})`);
    }
  }

  const tts = await getTTSClientForUser(userId, targetModel);
  if (!tts) {
    throw new Error('Audio needs a DeepInfra or OpenRouter API key for the Kokoro voices. Please add one in Settings.');
  }
  return {
    provider: ttsProviderName(tts.client.baseURL),
    name: `${tts.model} ${targetVoice}`,
    speak: async (input) => {
      // The router may rewrite the model id ('hexgrad/kokoro-82m' via OpenRouter)
      const response = await tts.client.audio.speech.create({
        model: tts.model,
        voice: targetVoice as any,
        input,
        response_format: 'mp3',
      });
      return Buffer.from(await response.arrayBuffer());
    },
  };
}

async function googleSpeaker(userId: number, language: SpokenLanguage): Promise<Speaker> {
  const voice = await googleVoiceFor(userId, language);
  if (!voice) throw new Error('This audio needs a Google Cloud API key. Please add one in Settings.');
  return { provider: 'Google', ...voice };
}

export async function generateArticleAudio(
  articleText: string,
  userId: number,
  options: {
    voice?: string;
    instructions?: string;
    contentId?: number;
    maxAttempts?: number;
    language?: SpokenLanguage; // Dutch and French go to a Google voice (spokenLanguageFor)
  } = {}
): Promise<{ buffer: Buffer; chunks: number; chunkMetadata: ChunkMetadata[] }> {
  const maxAttempts = options.maxAttempts ?? PROCESSING_CONFIG.retry.maxAttempts;
  const language = options.language ?? 'en';
  let provider: string | null = null;
  try {
    const speaker = language === 'en' ? await kokoroSpeaker(userId, options.voice) : await googleSpeaker(userId, language);
    provider = speaker.provider;

    let textChunks = splitTextIntoChunks(articleText, PROCESSING_CONFIG.tts.chunkSize);
    // Google counts bytes, and a letter of another alphabet has up to 3 of them
    if (language !== 'en') {
      textChunks = textChunks.flatMap(t => Buffer.byteLength(t) > GOOGLE_MAX_BYTES ? splitTextIntoChunks(t, Math.floor(GOOGLE_MAX_BYTES / 3)) : [t]);
    }
    console.log(`Generating TTS audio using '${speaker.name}' (${speaker.provider}) for ${textChunks.length} chunk(s)...`);

    const allWords = articleText.split(/\s+/);
    const tempDir = getTempDir();
    await fs.mkdir(tempDir, { recursive: true });

    // --- CASE A: Single Chunk ---
    if (textChunks.length === 1) {
      console.log(`Single chunk (${textChunks[0].length} chars)`);
      let retries = maxAttempts;
      let delay = PROCESSING_CONFIG.retry.baseDelayMs;
      let finalBuffer: Buffer | null = null;
      let finalDuration = 0;

      while (retries > 0) {
        const tempFile = path.join(tempDir, `single_${Date.now()}.mp3`);
        const normalizedFile = path.join(tempDir, `normalized_${Date.now()}.mp3`);
        try {
          const buffer = await speaker.speak(textChunks[0]);

          // UPDATED: Validate buffer size (min 1KB) to catch empty responses
          if (buffer.length < 1024) throw new Error('Response buffer too small');

          await fs.writeFile(tempFile, buffer);

          // Re-encode through ffmpeg to produce proper MP3 headers (Xing/LAME).
          // Raw OpenAI TTS MP3s lack seeking headers, so browsers can't map
          // time-to-byte positions and audio.currentTime silently fails.
          // The same pass normalizes loudness (see LOUDNORM_TARGET).
          const loudStats = await measureFileLoudness(tempFile);
          if (!loudStats) console.warn('[FFmpeg] Loudness analysis failed, falling back to dynamic normalization');
          await new Promise<void>((resolve, reject) => {
            ffmpeg(tempFile)
              .audioFilters(loudnormFilter(loudStats))
              .audioFrequency(24000)
              .audioBitrate(SPEECH_BITRATE)
              .format('mp3')
              .on('end', () => resolve())
              .on('error', (err) => reject(err))
              .save(normalizedFile);
          });
          finalBuffer = await fs.readFile(normalizedFile);
          finalDuration = await getAudioDuration(normalizedFile);

          await fs.unlink(tempFile).catch(() => {});
          await fs.unlink(normalizedFile).catch(() => {});
          break;
        } catch (error: any) {
          await fs.unlink(tempFile).catch(() => {});
          await fs.unlink(normalizedFile).catch(() => {});
          console.warn(`Single chunk attempt failed: ${error.message}`);
          if (retries > 1) {
            await new Promise(resolve => setTimeout(resolve, delay));
            delay = Math.min(delay * 2, PROCESSING_CONFIG.retry.maxDelayMs);
            retries--;
          } else {
            throw error;
          }
        }
      }

      if (!finalBuffer) throw new Error('Failed to generate audio after retries');

      const chunkMetadata: ChunkMetadata[] = [{
        text: textChunks[0],
        startWord: 0,
        endWord: allWords.length - 1,
        duration: finalDuration,
        startTime: 0
      }];

      return { buffer: finalBuffer, chunks: 1, chunkMetadata };
    }

    // --- CASE B: Multiple Chunks ---
    const chunkFiles: string[] = [];
    const chunkMetadata: ChunkMetadata[] = [];
    const timestamp = Date.now();
    let currentWordIndex = 0;
    let currentTime = 0;

    try {
      for (let i = 0; i < textChunks.length; i++) {
        // Check if generation was cancelled before generating each chunk
        if (options.contentId) {
          const statusCheck = await query(
            'SELECT generation_status FROM content_items WHERE id = $1',
            [options.contentId]
          );
          if (statusCheck.rows.length > 0 && statusCheck.rows[0].generation_status === 'failed') {
            console.log(`[TTS] Generation cancelled for content ${options.contentId}, stopping at chunk ${i + 1}/${textChunks.length}`);
            throw new Error('Generation cancelled by user');
          }
        }

        console.log(`Generating chunk ${i + 1}/${textChunks.length}...`);
        
        if (options.contentId) {
          await query(
            'UPDATE content_items SET generation_progress = $1, current_operation = $2 WHERE id = $3',
            [Math.round(30 + (((i + 1) / textChunks.length) * 60)), `audio_chunk_${i + 1}_of_${textChunks.length}`, options.contentId]
          );
        }

        let retries = maxAttempts;
        let delay = PROCESSING_CONFIG.retry.baseDelayMs;
        let success = false;
        const chunkFile = path.join(tempDir, `chunk_${timestamp}_${i}.mp3`);

        while (retries > 0 && !success) {
          try {
            const buffer = await speaker.speak(textChunks[i]);

            // UPDATED: Size validation to catch network stream truncation
            if (buffer.length < 1024) throw new Error('Response buffer too small');

            await fs.writeFile(chunkFile, buffer);

            // UPDATED: Integrity check via ffprobe utility
            const duration = await getAudioDuration(chunkFile);
            const chunkWords = textChunks[i].split(/\s+/).length;

            chunkFiles.push(chunkFile);
            chunkMetadata.push({
              text: textChunks[i],
              startWord: currentWordIndex,
              endWord: currentWordIndex + chunkWords - 1,
              duration: duration,
              startTime: currentTime
            });

            currentWordIndex += chunkWords;
            currentTime += duration;
            success = true;

          } catch (error: any) {
            console.warn(`Chunk ${i + 1} failed: ${error.message}. Retries left: ${retries - 1}`);
            await fs.unlink(chunkFile).catch(() => {});

            if (retries > 1) {
              await new Promise(resolve => setTimeout(resolve, delay));
              delay = Math.min(delay * 2, PROCESSING_CONFIG.retry.maxDelayMs);
              retries--;
            } else {
              throw new Error(`Failed to generate valid chunk ${i + 1}: ${error.message}`, { cause: error });
            }
          }
        }
        
        if (i < textChunks.length - 1) await new Promise(resolve => setTimeout(resolve, 200));
      }

      const outputFile = path.join(tempDir, `concatenated_${timestamp}.mp3`);
      console.log(`Concatenating ${chunkFiles.length} audio files...`);
      
      if (options.contentId) {
         await query('UPDATE content_items SET generation_progress = $1, current_operation = $2 WHERE id = $3', [95, 'concatenating_audio', options.contentId]);
      }

      await concatenateAudioFiles(chunkFiles, outputFile);
      const finalBuffer = await fs.readFile(outputFile);

      await fs.unlink(outputFile).catch(console.error);
      for (const chunkFile of chunkFiles) await fs.unlink(chunkFile).catch(console.error);

      return { buffer: finalBuffer, chunks: textChunks.length, chunkMetadata };
    } catch (error) {
      for (const chunkFile of chunkFiles) await fs.unlink(chunkFile).catch(console.error);
      throw error;
    }
  } catch (error: any) {
    console.error('Error generating audio:', error);
    const message = error?.message || String(error);
    // A user cancellation ("Generation cancelled by user") must pass through unchanged so the
    // caller can tell it apart from a real API-key failure and not show a misleading error.
    if (message.includes('cancelled')) {
      throw error;
    }
    throw new TTSError('Failed to generate audio: ' + message, provider, isProviderBusy(error), { cause: error });
  }
}

// Guard against concurrent generation for the same content
const activeGenerations = new Set<number>();

// At most this many audio generations run at once, each from its start to the end of its
// read-along transcription. Every one holds its article, images and audio in memory: 18
// started within minutes on 2026-10-18 and took the backend up by about 950 MB. Later ones
// wait in line, oldest first, with current_operation 'waiting_for_audio_slot' on their card.
const AUDIO_JOB_SLOTS = 2;
let audioJobsRunning = 0;
const audioJobsWaiting: Array<() => void> = [];

function takeAudioJobSlot(): Promise<void> {
  if (audioJobsRunning < AUDIO_JOB_SLOTS) {
    audioJobsRunning++;
    return Promise.resolve();
  }
  return new Promise(resolve => audioJobsWaiting.push(() => { audioJobsRunning++; resolve(); }));
}

function freeAudioJobSlot(contentId: number): void {
  audioJobsRunning--;
  audioJobsWaiting.shift()?.();
  logMemory(`after the audio job for content ${contentId}`);
}

export async function generateAudioForContent(contentId: number, regenerate: boolean = false, excludeComments: boolean = false): Promise<{ audioUrl: string; warning?: string }> {
  if (activeGenerations.has(contentId)) {
    console.log(`[TTS] Generation already in progress for content ${contentId}, skipping duplicate`);
    return { audioUrl: '', warning: 'Generation already in progress' };
  }
  activeGenerations.add(contentId);
  let holdsSlot = false;
  // Set once the read-along transcription runs on after this function returns: it frees the
  // slot itself when it ends
  let slotPassedOn = false;

  try {
    if (audioJobsRunning >= AUDIO_JOB_SLOTS) {
      console.log(`[TTS] ${audioJobsRunning} audio generations running, content ${contentId} waits in line`);
      await query(
        "UPDATE content_items SET current_operation = 'waiting_for_audio_slot' WHERE id = $1 AND generation_status <> 'failed'",
        [contentId]
      );
    }
    await takeAudioJobSlot();
    holdsSlot = true;
    // The user can cancel while the job waits (cancel-generation sets 'failed')
    const waited = await query('SELECT generation_status, current_operation FROM content_items WHERE id = $1', [contentId]);
    if (waited.rows[0]?.generation_status === 'failed') throw new Error('Generation cancelled by user');
    if (waited.rows[0]?.current_operation === 'waiting_for_audio_slot') {
      await query("UPDATE content_items SET current_operation = 'audio' WHERE id = $1", [contentId]);
    }

    // Explicit column list (never SELECT *): this runs at the START of every audio
    // (re)generation. SELECT * pulls audio_data (the old 10-50MB BYTEA blob) plus
    // transcript_words / content_alignment into memory for nothing, on a regenerate
    // that's tens of MB loaded just to be overwritten seconds later. Only these columns
    // are actually read below; if you use a new content field here, add it to this list.
    const contentResult = await query(
      `SELECT id, user_id, type, html_content, content, image_alt_text_data,
              url, title, author, published_at, karma, comments, comment_source
         FROM content_items WHERE id = $1`,
      [contentId]
    );
    if (contentResult.rows.length === 0) throw new Error('Content not found');
    const content = contentResult.rows[0];

    let sourceContent = content.html_content || content.content || '';
    if (!sourceContent) throw new Error('No content to convert to audio');

    const language = await spokenLanguageFor(content.user_id, sourceContent);
    if (language !== 'en') console.log(`[TTS] The text of content ${contentId} is in '${language}', so a Google voice speaks it`);

    let imageAltTextData = content.image_alt_text_data;
    // Descriptions in another language than the audio are written again. Audio made before the
    // user had a Google key has English ones.
    const oldDescriptions = Object.values(imageAltTextData?.descriptions || {}).join(' ');
    const redoImages = regenerate || (language !== 'en' && oldDescriptions !== '' && languageOf(oldDescriptions) !== language);

    // Step 1: Process images (0-20% progress)
    const imageAltTextEnabled = await getUserSetting(content.user_id, 'image_alt_text_enabled');

    if (imageAltTextEnabled !== 'false' && sourceContent) {
      try {
        console.log(`[TTS] Processing image descriptions (regenerate: ${regenerate})...`);

        const imageService = new ImageAltTextService(content.user_id, language);
        imageAltTextData = await imageService.smartRegenerate(
          sourceContent,
          imageAltTextData, // existing data or null
          // Progress callback
          async (current, total) => {
            console.log(`[TTS] Image progress callback triggered: ${current}/${total}`);
            // Scale progress between 0% and 20%
            const progressPercent = Math.round((current / total) * 20);

            console.log(`[TTS] Updating DB: progress=${progressPercent}%, operation=processing_image_${current}_of_${total}`);
            await query(
              'UPDATE content_items SET generation_progress = $1, current_operation = $2 WHERE id = $3',
              [
                progressPercent,
                `processing_image_${current}_of_${total}`,
                contentId
              ]
            );
            console.log(`[TTS] DB update complete for image ${current}/${total}`);  
          },
          redoImages // true describes every image again, not only the new ones
        );


        // Save JSONB data (never modify html_content)
        await query(
          'UPDATE content_items SET image_alt_text_data = $1, images_processed = $2, generation_progress = $3 WHERE id = $4',
          [imageAltTextData, true, 20, contentId]
        );

        console.log(`[TTS] Processed ${Object.keys(imageAltTextData.descriptions).length} image descriptions`);
      } catch (error) {
        console.error('[TTS] Image alt-text generation failed:', error);
        // Continue with TTS generation even if image processing fails
      }
    }

    // Step 2: Replace images with narration text (if we have descriptions AND the feature is enabled)
    // IMPORTANT: Must check imageAltTextEnabled here too! Old Gemini descriptions persist in the
    // database (image_alt_text_data column) even after the user turns off the toggle. Without this
    // check, stale English descriptions get injected into non-English articles, causing Whisper to
    // drop content during English→native language transitions (8+ seconds of missing transcript).
    if (imageAltTextEnabled !== 'false' && imageAltTextData?.descriptions && Object.keys(imageAltTextData.descriptions).length > 0) {
      // PASS content.url as the third argument here:
      sourceContent = injectImageNarrations(sourceContent, imageAltTextData.descriptions, content.url || undefined, language);

      console.log('[TTS] Injected image narrations into HTML for audio script');
      // sourceContent now has "An image is displayed showing..." text instead of <img> tags
      // Original html_content in database remains unchanged
    } else if (imageAltTextEnabled === 'false') {
      console.log('[TTS] Image descriptions disabled by user, skipping injection');
    }

    // Step 3: Script content for listening (20-30% progress)
    let articleBodyScript = '';
    console.log('[TTS] Running Scriptwriter to format HTML for audio...');
    await query(
      'UPDATE content_items SET current_operation = $1, generation_progress = $2 WHERE id = $3',
      ['scripting_content', 20, contentId]
    );

    const chatConfig = await getChatClientForJob(content.user_id, 'narration');
    if (!chatConfig) {
        // No silent downgrade (user decision 2026-07-22): unscripted narration (raw
        // symbols and digits, junk text, no quote markers) is a worse experience the
        // user would never know about. Fail loudly; the card + player show the error.
        throw new Error('No LLM configured for the narration scriptwriter. Add an API key (OpenAI, DeepInfra, OpenRouter, Anthropic, or Gemini) in Settings.');
    }
    if (sourceContent.includes('<')) {
        console.log(`[TTS] Scriptwriter using model: ${chatConfig.model}`);
        articleBodyScript = await scriptArticleForListening(content.user_id, sourceContent, chatConfig.client, chatConfig.model, chatConfig.extraParams, language);
    } else {
        // Tagless plain text: nothing HTML-shaped to script, plain extraction is the
        // correct path here, not a degradation.
        articleBodyScript = htmlToNarrationText(sourceContent, language);
    }

    // Log whether image narrations survived the scriptwriter
    const imageNarrationCount = articleBodyScript.split(PHRASES[language].imageStart).length - 1;
    if (imageAltTextData?.descriptions && Object.keys(imageAltTextData.descriptions).length > 0) {
      console.log(`[TTS] Script contains ${imageNarrationCount} image narration(s) (expected ${Object.keys(imageAltTextData.descriptions).length})`);
    }

    await query('UPDATE content_items SET generation_progress = $1 WHERE id = $2', [30, contentId]);

    // Shared with the summary audio's header, see buildNarrationIntro above.
    let fullScript = buildNarrationIntro(content, 'full', language);

    fullScript += articleBodyScript;

    // Recorded on the item after generation, so alignment knows whether comment
    // elements exist in THIS audio (instead of guessing from current settings).
    let commentsInAudio = false;
    if (excludeComments) {
      console.log(`[TTS] Skipping comment narration: excluded by user request`);
    } else if (content.comments) {
       try {
          const comments = typeof content.comments === 'string' ? JSON.parse(content.comments) : content.comments;
          if (comments && comments.length > 0) {
              const totalCount = countAllComments(comments);
              const isLessWrong = content.comment_source === 'lesswrong' || (content.url ? content.url.includes('lesswrong.com') : false);
              const isSubstack = content.comment_source === 'substack' || (!content.comment_source && (content.url?.includes('substack.com') || content.html_content?.includes('substackcdn.com')));

              // The same rule the automatic audio's length cap counts comments by
              if (await settingsNarrateComments(content)) {
                console.log(`[TTS] Formatting ${comments.length} top-level comments (${totalCount} total with replies) for narration`);
                fullScript += `\n\n${PHRASES[language].comments(totalCount)}\n\n` + formatCommentsForNarration(comments, false, undefined, isLessWrong, isSubstack, language);
                commentsInAudio = true;
              } else {
                console.log(`[TTS] Skipping comment narration (${totalCount} comments): disabled by user setting`);
              }
          }
       } catch (e) {
           console.error("Failed to parse comments for audio:", e);
       }
    }

    // Step 4: Generate audio chunks (30-90% progress)
    console.log(`[TTS] Sending script (${fullScript.length} chars) to audio engine...`);
    await query(
      'UPDATE content_items SET current_operation = $1, generation_progress = $2 WHERE id = $3',
      ['synthesizing_audio', 30, contentId]
    );

    const { buffer: audioBuffer, chunks, chunkMetadata } = await generateArticleAudio(fullScript, content.user_id, {
      contentId: contentId,
      language,
    });

    // Audio synthesized: record what this audio actually contains (see migration 025).
    await query('UPDATE content_items SET comments_in_audio = $1 WHERE id = $2', [commentsInAudio, contentId]);

    let warning: string | undefined;
    if (chunks > 1) {
      const estimatedMinutes = Math.round(fullScript.length / 900);
      warning = `Generated complete audio in ${chunks} parts (~${estimatedMinutes} minutes).`;
    }

    // Step 5: Final processing (90-95% progress)
    await query(
      'UPDATE content_items SET current_operation = $1, generation_progress = $2 WHERE id = $3',
      ['finalizing_audio', 90, contentId]
    );

    const tempDir = getTempDir();
    const tempFilePath = path.join(tempDir, `final_${contentId}.mp3`);
    let audioDuration = 0;
    try {
      await fs.writeFile(tempFilePath, audioBuffer);
      audioDuration = Math.floor(await getAudioDuration(tempFilePath));
      await fs.unlink(tempFilePath).catch(() => {});
    } catch (e) { console.error(e); }

    const port = process.env.PORT || '8080';
    const backendUrl = process.env.BACKEND_URL
      || (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : null)
      || `http://localhost:${port}`;
    const audioUrl = `${backendUrl}/api/content/${contentId}/audio`;

    // Store audio on the volume as a file (cheap disk) instead of a Postgres BYTEA blob
    // (expensive RAM, Postgres caches blobs for days). If the disk write fails for any
    // reason, fall back to storing the blob in the DB so audio is never lost. Serving
    // (index.ts) checks the disk file first and falls back to the blob, so both work.
    const savedToDisk = await saveAudioFile(contentId, audioBuffer);
    if (savedToDisk) {
      await query(
        'UPDATE content_items SET audio_data = NULL, audio_url = $1, duration = $2, file_size = $3, tts_chunks = $4, generation_status = $5, transcript = NULL, transcript_words = NULL, audio_generated_at = NOW() WHERE id = $6',
        [audioUrl, audioDuration, audioBuffer.length, JSON.stringify(chunkMetadata), 'ready', contentId]
      );
      console.log(`✓ Audio stored on disk for content ${contentId} (${(audioBuffer.length / 1048576).toFixed(1)} MB)`);
    } else {
      await query(
        'UPDATE content_items SET audio_data = $1, audio_url = $2, duration = $3, file_size = $4, tts_chunks = $5, generation_status = $6, transcript = NULL, transcript_words = NULL, audio_generated_at = NOW() WHERE id = $7',
        [audioBuffer, audioUrl, audioDuration, audioBuffer.length, JSON.stringify(chunkMetadata), 'ready', contentId]
      );
      console.log(`✓ Audio stored in DB (disk write failed) for content ${contentId}`);
    }

    // Step 6: Transcription (95-100% progress)
    // User opt-out: audio only, no transcription/alignment (saves Whisper + LLM cost).
    // The per-item "Regenerate transcript" action still works for items where the
    // user wants read-along after all.
    const readAlongEnabled = await getUserSetting(content.user_id, 'generate_read_along');
    if (readAlongEnabled === 'false') {
      console.log('[TTS] Read-along disabled by user setting, skipping transcription + alignment');
      await query(
        'UPDATE content_items SET generation_status = $1, generation_progress = $2, current_operation = NULL WHERE id = $3',
        ['completed', 100, contentId]
      );
      return { audioUrl, warning };
    }

    console.log('[TTS] Triggering auto-transcription for Read Along...');
    await query(
      'UPDATE content_items SET current_operation = $1, generation_progress = $2 WHERE id = $3',
      ['transcribing', 95, contentId]
    );

    const readAlong = transcribeWithTimestamps(audioBuffer, content.user_id, undefined, language === 'en' ? undefined : language)
      .then(async (transcriptResult) => {
          // Fix Whisper dropping the title: if the first word starts after 3s,
          // Whisper likely "consumed" the title (because the prompt matches the
          // spoken opening). Inject a synthetic anchor word at 0.0s so the LLM
          // alignment can anchor the title element to the start of the audio.
          if (transcriptResult.words.length > 0 && transcriptResult.words[0].start > 3.0) {
            console.log(`[TTS] Whisper dropped opening ${transcriptResult.words[0].start.toFixed(1)}s: injecting title anchor at 0.0s`);
            transcriptResult.words.unshift({
              word: content.title || 'Title',
              start: 0.0,
              end: Math.min(transcriptResult.words[0].start, 3.0),
            });
          }

          console.log(`[TTS] Transcription complete (${transcriptResult.words.length} words). Saving...`);

          // Detect trailing silence/junk: if Whisper's last word ends well
          // before the file's reported duration, the audio likely has unplayable
          // padding at the end. The mp3 header reports the wrong length but
          // the browser trusts it, so seeking past real content fails (timeline
          // jumps to 0). Cap stored duration to last_word.end + 2s buffer.
          let durationOverride: number | null = null;
          if (transcriptResult.words.length > 0 && audioDuration > 0) {
            const lastWordEnd = transcriptResult.words[transcriptResult.words.length - 1].end;
            const gap = audioDuration - lastWordEnd;
            if (gap > 30) {
              durationOverride = Math.ceil(lastWordEnd) + 2;
              console.warn(`[TTS] Trimming stored duration: file says ${audioDuration}s but last transcribed word ends at ${lastWordEnd.toFixed(1)}s. Using ${durationOverride}s.`);
            }
          }

          if (durationOverride !== null) {
            await query(
              'UPDATE content_items SET transcript = $1, transcript_words = $2, duration = $3, generation_progress = $4, current_operation = $5, updated_at = CURRENT_TIMESTAMP, wallabag_needs_push = TRUE WHERE id = $6',
              [transcriptResult.text, JSON.stringify(transcriptResult.words), durationOverride, 97, 'aligning_content', contentId]
            );
          } else {
            await query(
              'UPDATE content_items SET transcript = $1, transcript_words = $2, generation_progress = $3, current_operation = $4, updated_at = CURRENT_TIMESTAMP, wallabag_needs_push = TRUE WHERE id = $5',
              [transcriptResult.text, JSON.stringify(transcriptResult.words), 97, 'aligning_content', contentId]
            );
          }

          // Run LLM alignment for articles and text items
          if (content.html_content || content.type === 'text') {
            console.log('[TTS] Running LLM-based content alignment...');
            try {
              const alignment = await generateLLMAlignment(
                contentId,
                content.user_id,
                transcriptResult.words
              );

              await query(
                'UPDATE content_items SET content_alignment = $1, generation_status = $2, generation_progress = $3, current_operation = NULL WHERE id = $4',
                [JSON.stringify(alignment), 'completed', 100, contentId]
              );

              console.log(`[TTS] LLM alignment complete: ${alignment.elements.length} elements timestamped`);
            } catch (alignError) {
              console.error('[TTS] LLM alignment failed:', alignError);
              // The audio and transcript are fine, but read-along will be missing.
              // Surface that as a visible failure (card shows the error + a Retry
              // that maps failed_transcript -> regenerate transcript) instead of
              // silently "completing" without read-along.
              const msg = ((alignError as Error)?.message || String(alignError)).slice(0, 300);
              await query(
                "UPDATE content_items SET generation_status = 'failed', generation_error = $1, generation_progress = 100, current_operation = 'failed_transcript' WHERE id = $2",
                [`Audio and transcript are ready, but read-along alignment failed: ${msg}`, contentId]
              );
            }
          } else {
            // No html_content (podcasts), mark as completed after transcription
            await query(
              'UPDATE content_items SET generation_status = $1, generation_progress = $2, current_operation = NULL WHERE id = $3',
              ['completed', 100, contentId]
            );
          }
      })
      .catch(async (err) => {
          console.error('[TTS] Auto-transcription failed:', err);
          // The audio is ready and playable, but read-along will be missing. Surface
          // it (card error + Retry -> regenerate transcript) instead of silently
          // "completing"; a missing API key would otherwise be invisible.
          const msg = (err?.message || String(err)).slice(0, 300);
          await query(
            "UPDATE content_items SET generation_status = 'failed', generation_error = $1, generation_progress = 100, current_operation = 'failed_transcript' WHERE id = $2",
            [`Audio is ready, but transcription for read-along failed: ${msg}`, contentId]
          );
      });
    // The slot stays taken until the read-along work ends, whichever way it ends
    slotPassedOn = true;
    readAlong.then(() => freeAudioJobSlot(contentId), () => freeAudioJobSlot(contentId));

    return { audioUrl, warning };

  } catch (error) {
    console.error('Error generating audio for content:', error);
    throw error;
  } finally {
    activeGenerations.delete(contentId);
    if (holdsSlot && !slotPassedOn) freeAudioJobSlot(contentId);
  }
}
