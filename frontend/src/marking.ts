// The highlight button and the watch's: what part of the playing item they mark, and the
// change itself (the rules are in highlights.ts).
//
// The part playing now is:
//   - articles and texts: the read-along block being read (content_alignment, the same
//     element the Transcript tab outlines in blue). Only the article's own blocks count, not
//     the title, the byline or a comment.
//   - podcasts and videos: the previous sentence and the current one (sentenceSpan), unless
//     the word being spoken already sits in a mark: then that mark.

import { contentAPI } from './api';
import type { ContentItem } from './types';
import {
  applyMarks,
  cleanRanges,
  markableBlocks,
  markedRefs,
  normalizeText,
  rangeIndexAt,
  refKey,
  sentenceSpan,
  setBlockMarked,
  withRange,
  withoutRangeAt,
  type BlockRef,
  type MarkRange,
} from './highlights';

interface AlignmentElement {
  type: string;
  html: string;
  startTime: number;
}

/** The read-along element types that are the article's own text */
const BODY_TYPES = new Set(['heading', 'paragraph', 'image', 'blockquote', 'tweet', 'list', 'code-block', 'llm-block']);

// HTML parsed into an inert document: nothing in it loads or runs
function parseInto(html: string): HTMLElement {
  const doc = new DOMParser().parseFromString('<!DOCTYPE html><body><div></div></body>', 'text/html');
  const root = doc.body.firstElementChild as HTMLElement;
  root.innerHTML = html;
  return root;
}

function parseAlignment(raw: unknown): AlignmentElement[] | null {
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!parsed || parsed.version !== 'llm-v1' || !Array.isArray(parsed.elements)) return null;
    return parsed.elements as AlignmentElement[];
  } catch {
    return null;
  }
}

export interface AlignmentBlocks {
  /** Per read-along element: its blocks (null for the title, the byline, a comment) */
  refs: Array<BlockRef[] | null>;
  starts: number[];
}

// One entry each: the item playing changes rarely, and these run on every playback tick
let alignmentCache: { raw: unknown; value: AlignmentBlocks | null } | null = null;
let markedCache: { html: string; keys: Set<string> } | null = null;

/** The blocks of each read-along element, numbered across the whole article like
 *  refsOf() numbers them in the text itself */
export function alignmentBlocks(raw: unknown): AlignmentBlocks | null {
  if (alignmentCache && alignmentCache.raw === raw) return alignmentCache.value;
  const elements = raw ? parseAlignment(raw) : null;
  let value: AlignmentBlocks | null = null;
  if (elements) {
    const seen = new Map<string, number>();
    value = {
      refs: elements.map((el) => {
        if (!BODY_TYPES.has(el.type) || typeof el.html !== 'string') return null;
        return markableBlocks(parseInto(el.html)).map((block) => {
          const text = normalizeText(block.textContent || '');
          const n = seen.get(text) ?? 0;
          seen.set(text, n + 1);
          return { text, n };
        });
      }),
      starts: elements.map((el) => el.startTime),
    };
  }
  alignmentCache = { raw, value };
  return value;
}

/** The keys (refKey) of the marked blocks in an article's text */
export function markedKeys(html: string | null | undefined): Set<string> {
  const source = html || '';
  if (markedCache && markedCache.html === source) return markedCache.keys;
  const keys = new Set(/<mark[\s>]/i.test(source) ? markedRefs(parseInto(source)).map(refKey) : []);
  markedCache = { html: source, keys };
  return keys;
}

/** The read-along element at `time`: the last narrated one that started by then, the same
 *  rule as the Transcript tab's blue outline */
function elementAt(starts: number[], time: number): number {
  let index = -1;
  for (let i = 0; i < starts.length; i++) {
    if (starts[i] < 0) continue;
    if (starts[i] <= time) index = i;
    else break;
  }
  return index;
}

/** An element's HTML as the Transcript tab shows it: its blocks marked as the article's text
 *  says, whatever marks the copy itself carries. `refs` are the element's own blocks. */
export function elementHtmlWithMarks(html: string, refs: BlockRef[] | null, keys: Set<string>): string {
  if (!refs || refs.length === 0) return html;
  const wanted = refs.map((r) => keys.has(refKey(r)));
  if (!wanted.some(Boolean) && !/<mark[\s>]/i.test(html)) return html;
  const root = parseInto(html);
  const blocks = markableBlocks(root);
  if (blocks.length !== refs.length) return html;
  blocks.forEach((block, i) => setBlockMarked(block, wanted[i]));
  return root.innerHTML;
}

type Word = { word: string; start: number | string };

export type MarkTarget =
  | { kind: 'blocks'; refs: BlockRef[]; marked: boolean }
  | { kind: 'range'; range: MarkRange; at: number; marked: boolean };

/** Whether the item can have marks made by the button at all */
export function canMarkItem(content: ContentItem, words: Word[]): boolean {
  if (content.type === 'podcast_episode' || content.type === 'video') return words.length > 0;
  return !!content.html_content && !!alignmentBlocks(content.content_alignment);
}

/** What the button marks or unmarks now. null: nothing to mark here (the title or a comment
 *  plays, or no word yet) */
export function markTargetAt(content: ContentItem, time: number, words: Word[], wordIndex: number): MarkTarget | null {
  if (content.type === 'podcast_episode' || content.type === 'video') {
    if (wordIndex < 0 || wordIndex >= words.length) return null;
    const at = Number(words[wordIndex].start);
    const ranges = cleanRanges(content.highlights);
    const i = rangeIndexAt(ranges, at);
    if (i >= 0) return { kind: 'range', range: ranges[i], at, marked: true };
    const [first, last] = sentenceSpan(words, wordIndex);
    return { kind: 'range', range: { from: Number(words[first].start), to: Number(words[last].start) }, at, marked: false };
  }
  if (!content.html_content) return null;
  const blocks = alignmentBlocks(content.content_alignment);
  if (!blocks) return null;
  const index = elementAt(blocks.starts, time);
  const refs = index >= 0 ? blocks.refs[index] : null;
  if (!refs || refs.length === 0) return null;
  const keys = markedKeys(content.html_content);
  return { kind: 'blocks', refs, marked: refs.every((r) => keys.has(refKey(r))) };
}

/** The change a tap makes, worked out here at once so the button and the text follow the
 *  tap without waiting for the server. `marked`: what the blocks become. */
export function predictBlocks(content: ContentItem, refs: BlockRef[], marked: boolean): Partial<ContentItem> {
  if (!content.html_content) return {};
  const root = parseInto(content.html_content);
  return applyMarks(root, refs, marked) > 0 ? { html_content: root.innerHTML } : {};
}

export function predictToggle(content: ContentItem, target: MarkTarget): Partial<ContentItem> {
  if (target.kind === 'blocks') return predictBlocks(content, target.refs, !target.marked);
  const ranges = cleanRanges(content.highlights);
  return { highlights: target.marked ? withoutRangeAt(ranges, target.at) : withRange(ranges, target.range) };
}

/** Saves a tap of the button. Returns the fields the server now has. */
export async function saveToggle(content: ContentItem, target: MarkTarget): Promise<Partial<ContentItem>> {
  if (target.kind === 'blocks') return saveBlocks(content, target.refs, !target.marked);
  const r = target.marked
    ? await contentAPI.setMarks(content.id, { at: target.at, marked: false })
    : await contentAPI.setMarks(content.id, { range: target.range, marked: true });
  return { highlights: r.data.highlights ?? [] };
}

export async function saveBlocks(content: ContentItem, refs: BlockRef[], marked: boolean): Promise<Partial<ContentItem>> {
  const r = await contentAPI.setMarks(content.id, { blocks: refs, marked });
  return typeof r.data.html_content === 'string' ? { html_content: r.data.html_content } : {};
}
