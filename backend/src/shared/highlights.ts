// Highlights: the parts of an item the user marked, shown in yellow like Obsidian's ==text==.
//
// Two kinds, because the two kinds of text differ:
//   - Articles and texts: whole paragraphs (blocks), marked as <mark> inside html_content
//     itself. So Copy content and Edit content show them as ==text==, and Wallabag gets them.
//   - Podcasts and videos: their transcript is one stream of words without paragraphs. A mark
//     there is a stretch of time, { from, to } in seconds (the start of its first and of its
//     last word), stored in the item's `highlights` column.
//
// A block is found again by its text, never by its position in the page: the Transcript tab
// shows copies of the blocks (content_alignment), and a Refetch gives new HTML. A BlockRef is
// a block's text with whitespace collapsed, plus how many blocks before it have that same
// text (n), so two equal paragraphs stay apart. This compares text for EQUALITY only, between
// two copies of the same article text, never against a transcript (CLAUDE.md forbids fuzzy
// matching and matching against a transcript).
//
// This file is shared byte for byte with backend/src/shared/highlights.ts. It only uses the
// DOM API, which the browser and the backend's jsdom both give.

/** The elements that count as one block: the innermost of these that hold text */
const BLOCK_SELECTOR = 'p, li, h1, h2, h3, h4, h5, h6, pre, blockquote, figcaption, td, th, dt, dd';
/** Lines that are not text of the article: a tweet card's author and footer, an X post's
 *  author row and its time and views, the Transcript tab's byline */
const NOT_MARKABLE = '.tweet-author, .tweet-footer, .x-post-author, .x-post-meta, .content-author';

export interface BlockRef {
  text: string;
  n: number;
}

export interface MarkRange {
  from: number;
  to: number;
}

export function normalizeText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** The blocks under `root` that can be marked, in document order */
export function markableBlocks(root: ParentNode): Element[] {
  return Array.from(root.querySelectorAll(BLOCK_SELECTOR)).filter(
    (el) => !el.querySelector(BLOCK_SELECTOR) && !el.closest(NOT_MARKABLE) && normalizeText(el.textContent || '') !== ''
  );
}

/** One BlockRef per block, numbering equal texts 0, 1, 2 in document order */
export function refsOf(blocks: Element[]): BlockRef[] {
  const seen = new Map<string, number>();
  return blocks.map((block) => {
    const text = normalizeText(block.textContent || '');
    const n = seen.get(text) ?? 0;
    seen.set(text, n + 1);
    return { text, n };
  });
}

export function refKey(ref: BlockRef): string {
  return `${ref.n}\u0000${ref.text}`;
}

// True when every piece of text in `node` sits inside a <mark>
function textAllMarked(node: Node, inMark: boolean, found: { text: boolean }): boolean {
  if (node.nodeType === 3) {
    if (!(node.textContent || '').trim()) return true;
    found.text = true;
    return inMark;
  }
  if (node.nodeType !== 1) return true;
  const isMark = (node as Element).tagName.toLowerCase() === 'mark';
  for (const child of Array.from(node.childNodes)) {
    if (!textAllMarked(child, inMark || isMark, found)) return false;
  }
  return true;
}

/** A block counts as marked when all its text is marked (a few marked words from the
 *  editor do not make the whole block marked) */
export function isBlockMarked(block: Element): boolean {
  const found = { text: false };
  return textAllMarked(block, false, found) && found.text;
}

/** Marks a whole block with one <mark> around its content, or takes every mark out of it */
export function setBlockMarked(block: Element, marked: boolean): void {
  block.querySelectorAll('mark').forEach((m) => m.replaceWith(...Array.from(m.childNodes)));
  block.normalize();
  if (!marked) return;
  const mark = block.ownerDocument.createElement('mark');
  while (block.firstChild) mark.appendChild(block.firstChild);
  block.appendChild(mark);
}

/** Marks or unmarks the blocks under `root` that `refs` name. Returns how many changed. */
export function applyMarks(root: ParentNode, refs: BlockRef[], marked: boolean): number {
  const wanted = new Set(refs.map(refKey));
  const blocks = markableBlocks(root);
  let changed = 0;
  refsOf(blocks).forEach((ref, i) => {
    if (wanted.has(refKey(ref)) && isBlockMarked(blocks[i]) !== marked) {
      setBlockMarked(blocks[i], marked);
      changed++;
    }
  });
  return changed;
}

/** The marked blocks under `root` */
export function markedRefs(root: ParentNode): BlockRef[] {
  const blocks = markableBlocks(root);
  return refsOf(blocks).filter((_, i) => isBlockMarked(blocks[i]));
}

/** BlockRefs from a request body: at most 200, each with a text and a whole n */
export function cleanRefs(raw: unknown): BlockRef[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((r) => r && typeof r.text === 'string' && Number.isInteger(r.n) && r.n >= 0)
    .slice(0, 200)
    .map((r) => ({ text: normalizeText(r.text).slice(0, 20000), n: r.n }))
    .filter((r) => r.text !== '');
}

// ---- podcast and video transcripts -------------------------------------------------------

/** How far a mark reaches from the word being spoken: back to the start of the sentence
 *  before, and on to the end of the current sentence, but never more than these numbers of
 *  words (some transcripts run hundreds of words without a full stop) */
export const MARK_WORDS_BACK = 80;
export const MARK_WORDS_AHEAD = 20;
const SENTENCE_END = /[.!?]["')\]”’]*$/;
// Word times are in seconds, stored with a few decimals
const EPSILON = 0.001;

/** The first and last word index of the mark the button makes at word `index`: the previous
 *  sentence and the current one up to its full stop, within the limits above */
export function sentenceSpan(words: Array<{ word: string }>, index: number): [number, number] {
  const ends = (i: number) => SENTENCE_END.test(String(words[i]?.word ?? '').trim());
  let start = Math.max(0, index - MARK_WORDS_BACK);
  let found = 0;
  for (let i = index - 1; i >= start; i--) {
    if (ends(i) && ++found === 2) {
      start = i + 1;
      break;
    }
  }
  const last = Math.min(words.length - 1, index + MARK_WORDS_AHEAD);
  let end = index;
  while (end < last && !ends(end)) end++;
  return [start, end];
}

/** Valid ranges from stored or sent data, sorted, at most 2000 */
export function cleanRanges(raw: unknown): MarkRange[] {
  let list = raw;
  if (typeof list === 'string') {
    try {
      list = JSON.parse(list);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(list)) return [];
  return list
    .filter((r) => r && Number.isFinite(r.from) && Number.isFinite(r.to) && r.from >= 0 && r.to >= r.from)
    .map((r) => ({ from: Number(r.from), to: Number(r.to) }))
    .sort((a, b) => a.from - b.from)
    .slice(0, 2000);
}

/** The index of the range that holds the time `t`, or -1 */
export function rangeIndexAt(ranges: MarkRange[], t: number): number {
  return ranges.findIndex((r) => t >= r.from - EPSILON && t <= r.to + EPSILON);
}

/** The ranges with `added` in them: ranges it overlaps become one */
export function withRange(ranges: MarkRange[], added: MarkRange): MarkRange[] {
  let from = added.from;
  let to = added.to;
  const kept: MarkRange[] = [];
  for (const r of ranges) {
    if (r.to + EPSILON < from || r.from - EPSILON > to) kept.push(r);
    else {
      from = Math.min(from, r.from);
      to = Math.max(to, r.to);
    }
  }
  return [...kept, { from, to }].sort((a, b) => a.from - b.from);
}

/** The ranges without the one that holds the time `t` */
export function withoutRangeAt(ranges: MarkRange[], t: number): MarkRange[] {
  const i = rangeIndexAt(ranges, t);
  return i < 0 ? ranges : ranges.filter((_, j) => j !== i);
}

/** For each word, whether a range holds its start */
export function markedWordFlags(words: Array<{ start: number | string }>, ranges: MarkRange[]): boolean[] {
  if (ranges.length === 0) return words.map(() => false);
  return words.map((w) => rangeIndexAt(ranges, Number(w.start)) >= 0);
}
