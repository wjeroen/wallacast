import { JSDOM } from 'jsdom';
import { applyMarks, markedRefs, type BlockRef } from '../shared/highlights.js';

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
