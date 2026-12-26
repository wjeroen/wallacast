// Footnotes look the same whatever site an article comes from: a small raised blue number in
// the text, and a blue number in front of the note, which goes back to the text.
//
// Every site builds them in its own way (a ^ or ↩ link, a list number, a number in a <span>, a
// number link next to the note), so this puts the same classes on all of them and App.css
// gives those one look. It only changes what is shown: the stored article stays as it is, and
// so does the text of every block here, because bookmarks find a block by its text
// (highlights.ts). A site's own mark is hidden, not removed.

import { footnoteLabel, isNoteBackLink, isNoteId, isNoteLink, printedNoteNumber } from './markdown';

const HAS_FOOTNOTES = /href="#(user-content-)?(fn|footnote-|citation-|note-)/i;

// Shows `label` on a link in place of the link's own text, whose tags (<sup>, <strong>) lose
// their look, inside the link and around it
function dress(link: Element, className: string, label: string, within: Element | null): void {
  for (let el = link.parentElement; el && el !== within; el = el.parentElement) {
    if (!/^(SUP|STRONG|B|SPAN)$/.test(el.tagName) || (el.textContent || '').trim() !== (link.textContent || '').trim()) break;
    el.classList.add('wc-note-plain');
  }
  const own = link.ownerDocument.createElement('span');
  own.className = 'wc-note-own';
  own.append(...Array.from(link.childNodes));
  link.append(own);
  link.classList.add(className);
  link.setAttribute('data-wc-note', label);
}

// The number of a note: of the list it is in, of its own number link (Substack), or the one
// printed in front of it (Anthropic)
function noteNumber(note: Element): string {
  if (note.tagName === 'DIV') return footnoteLabel(note.querySelector(':scope > a.footnote-number')?.textContent ?? '');
  const list = note.parentElement;
  if (note.tagName === 'LI' && list?.tagName === 'OL') {
    const start = parseInt(list.getAttribute('start') || '1', 10) || 1;
    return String(start + Array.from(list.children).filter((c) => c.tagName === 'LI').indexOf(note));
  }
  const first = note.firstElementChild;
  return first?.tagName === 'SPAN' ? footnoteLabel(first.textContent).replace(/^0+(?=\d)/, '') : '';
}

/** Gives every footnote in a piece of HTML the same classes. Runs before the sanitizer. */
export function markFootnotes(html: string): string {
  if (!HAS_FOOTNOTES.test(html)) return html;
  const doc = new DOMParser().parseFromString('<!DOCTYPE html><body></body>', 'text/html');
  const root = doc.body;
  root.innerHTML = html;

  root.querySelectorAll('li, p[id], div.footnote').forEach((note) => {
    if (note.parentElement?.closest('.wc-note')) return; // a list or paragraph inside a note
    const back = Array.from(note.querySelectorAll('a[href^="#"]')).find(isNoteBackLink);
    if (note.tagName === 'DIV' ? !note.querySelector(':scope > .footnote-content') : !isNoteId(note.id) && !(back && note.tagName === 'LI')) return;
    const label = noteNumber(note);
    if (!label && note.tagName !== 'DIV') return;
    note.classList.add('wc-note');
    if (note.tagName === 'LI') note.parentElement?.classList.add('wc-note-list');
    printedNoteNumber(note, label)?.classList.add('wc-note-own');
    if (back) dress(back, 'wc-note-number', label, note);
    else if (label) note.setAttribute('data-wc-note', label);
  });

  root.querySelectorAll('a[href^="#"]').forEach((a) => {
    const label = footnoteLabel(a.textContent);
    if (label && isNoteLink(a)) dress(a, 'wc-note-mark', label, null);
  });

  return root.innerHTML;
}
