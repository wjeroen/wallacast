import { JSDOM } from 'jsdom';
import { applyMarks, isBlockMarked, markableBlocks, markedRefs, normalizeText, type BlockRef } from '../shared/highlights.js';

/**
 * Highlights in an article's html_content, with jsdom (the rules are in shared/highlights.ts).
 *
 * The HTML goes into a <div> through innerHTML, the parse the browser also uses for a part of
 * a page. A whole-document parse would move a leading <style> (kept for math) into <head>,
 * and it would be lost when the body is written back.
 */
function parseInto(html: string): HTMLElement {
  const dom = new JSDOM('<!DOCTYPE html><body><div></div></body>');
  const root = dom.window.document.body.firstElementChild as HTMLElement;
  root.innerHTML = html;
  return root;
}

/** The HTML with the blocks `refs` names marked or unmarked. Unchanged HTML comes back as
 *  the same string, so nothing is written for it. */
export function setHtmlMarks(html: string, refs: BlockRef[], marked: boolean): { html: string; changed: number } {
  if (!html || refs.length === 0) return { html, changed: 0 };
  const root = parseInto(html);
  const changed = applyMarks(root, refs, marked);
  return { html: changed > 0 ? root.innerHTML : html, changed };
}

/** A Refetch or a Wallabag sync replaces the text: the new text gets the marks of the old
 *  text's blocks whose text did not change. */
export function carryMarks<T extends string | null | undefined>(oldHtml: string | null | undefined, newHtml: T): { html: T | string; carried: number } {
  if (!oldHtml || !newHtml || !/<mark[\s>]/i.test(oldHtml)) return { html: newHtml, carried: 0 };
  const refs = markedRefs(parseInto(oldHtml));
  if (refs.length === 0) return { html: newHtml, carried: 0 };
  const { html, changed } = setHtmlMarks(newHtml, refs, true);
  return { html, carried: changed };
}

// A block that opens with a <mark> of ours. A <mark> with attributes comes from the website.
const BOOKMARK_START = /<(p|li|h[1-6]|pre|blockquote|figcaption|td|th|dt|dd)(?:\s[^>]*)?>(?=\s*<mark>)/gi;

/** The texts of the bookmarked blocks (whole marked blocks) in an article's html_content, in
 *  document order, for the library's Bookmarks filter. It parses only the blocks that open
 *  with a mark, not the whole article, because the filter reads every article with marks at
 *  once. A line break counts as a space. */
export function bookmarkTexts(html: string): string[] {
  const texts: string[] = [];
  let root: HTMLElement | null = null;
  for (const open of html.matchAll(BOOKMARK_START)) {
    const from = open.index + open[0].length;
    const to = html.slice(from).search(new RegExp(`</${open[1]}\\s*>`, 'i'));
    root ??= parseInto('');
    root.innerHTML = html.slice(from, to < 0 ? undefined : from + to);
    if (markableBlocks(root).length > 0 || !isBlockMarked(root)) continue;
    root.querySelectorAll('br').forEach((br) => br.replaceWith(' '));
    texts.push(normalizeText(root.textContent || ''));
  }
  return texts;
}
