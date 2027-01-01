// Footnotes get the same classes whatever site they come from (frontend/src/footnotes.ts), and
// the words of every block stay the same, because bookmarks find a block by its text.
// Run from backend/: npx tsx scripts/test-footnote-look.mts
// Not wired into any build.
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('');
(globalThis as any).DOMParser = window.DOMParser;
const { markFootnotes } = await import('../../frontend/src/footnotes.ts');
const { markableBlocks, normalizeText } = await import('../../frontend/src/highlights.ts');

const body = (html: string) => {
  const doc = new window.DOMParser().parseFromString('<body></body>', 'text/html');
  doc.body.innerHTML = html;
  return doc.body;
};
const blocks = (root: ParentNode) => markableBlocks(root).map((b) => normalizeText(b.textContent || ''));

// Two notes per site, the second one is number 2. `back`: the number goes back to the text.
const mark = (n: number, open: string, close: string) => `<p>Claim ${n}.${open}${close}</p>`;
const SITES: Record<string, { html: string; back: boolean }> = {
  Substack: {
    back: true,
    html: [1, 2].map((n) => mark(n, `<a class="footnote-anchor" id="footnote-anchor-${n}" href="#footnote-${n}">`, `${n}</a>`)).join('')
      + [1, 2].map((n) => `<div class="footnote"><a id="footnote-${n}" href="#footnote-anchor-${n}" class="footnote-number">${n}</a><div class="footnote-content"><p>Note ${n}.</p><p>More.</p></div></div>`).join(''),
  },
  LessWrong: {
    back: true,
    html: [1, 2].map((n) => mark(n, `<span id="fnrefabc${n}"><sup><a href="#fnabc${n}">`, `[${n}]</a></sup></span>`)).join('')
      + `<ol class="footnotes">${[1, 2].map((n) => `<li id="fnabc${n}"><span class="footnote-back-link"><sup><strong><a href="#fnrefabc${n}">^</a></strong></sup></span><div class="footnote-content"><p>Note ${n}.</p></div></li>`).join('')}</ol>`,
  },
  METR: {
    back: true,
    html: [1, 2].map((n) => mark(n, `<sup id="fnref:${n}"><a href="#fn:${n}" class="footnote">`, `${n}</a></sup>`)).join('')
      + `<ol>${[1, 2].map((n) => `<li id="fn:${n}"><p>Note ${n}.&nbsp;<a href="#fnref:${n}">↩︎</a></p></li>`).join('')}</ol>`,
  },
  OpenAI: {
    back: false,
    html: [1, 2].map((n) => mark(n, `<sup><span id="citation-top-${n}"><a href="#citation-bottom-${n}">`, `${n}</a></span></sup>`)).join('')
      + `<ol>${[1, 2].map((n) => `<li id="citation-bottom-${n}"><span>${n}</span><div><p>Note ${n}.</p></div></li>`).join('')}</ol>`,
  },
  Anthropic: {
    back: true,
    html: [1, 2].map((n) => mark(n, `<sup><a href="#footnote-${n}" id="footnote-ref-${n}">`, `${n}</a></sup>`)).join('')
      + [1, 2].map((n) => `<p id="footnote-${n}"><span>0${n}</span>Note ${n}.<a href="#footnote-ref-${n}"></a></p>`).join(''),
  },
  'an edited article': {
    back: true,
    html: [1, 2].map((n) => mark(n, `<sup class="footnote-ref" id="fnref-${n}"><a href="#fn-${n}">`, `[${n}]</a></sup>`)).join('')
      + `<section class="footnotes"><hr><ol>${[1, 2].map((n) => `<li id="fn-${n}">Note ${n}. <a href="#fnref-${n}" class="footnote-backref">↩</a></li>`).join('')}</ol></section>`,
  },
};

for (const [site, { html, back }] of Object.entries(SITES)) {
  const shown = body(markFootnotes(html));
  assert.deepEqual([...shown.querySelectorAll('a.wc-note-mark')].map((a) => a.getAttribute('data-wc-note')), ['1', '2'], `${site}: the numbers in the text`);
  const notes = [...shown.querySelectorAll('.wc-note')];
  assert.equal(notes.length, 2, `${site}: two notes`);
  assert.deepEqual(
    notes.map((n) => n.querySelector(':is(a.wc-note-number)')?.getAttribute('data-wc-note') ?? n.getAttribute('data-wc-note')),
    ['1', '2'],
    `${site}: the number in front of each note`
  );
  assert.equal(!!shown.querySelector('a.wc-note-number'), back, `${site}: the number goes back to the text`);
  // What is left to read, without the marks a site makes itself
  const visible = body(shown.innerHTML);
  visible.querySelectorAll('.wc-note-own').forEach((el) => el.remove());
  assert.deepEqual(
    [...visible.querySelectorAll('.wc-note')].map((n) => (n.textContent || '').replace(/\s+/g, ' ').trim().replace(/ ?More\.$/, '')),
    ['Note 1.', 'Note 2.'],
    `${site}: nothing but the note next to the number`
  );
  assert.deepEqual(blocks(shown), blocks(body(html)), `${site}: the blocks keep their words`);
}

// The Transcript tab gets each note in a list of its own, with the number to start from
const alone = body(markFootnotes('<ol start="7"><li id="fn7">Seven. <a href="#fnref7">^</a></li></ol>'));
assert.equal(alone.querySelector('a.wc-note-number')?.getAttribute('data-wc-note'), '7', 'a note alone in its list keeps its number');

// Other links and lists stay as they are
for (const html of [
  '<p>See <a href="#footnote-3">this long remark</a> and <a href="#note-on-method">the method</a>.</p>',
  '<ol><li><a href="#fn-chapter">A chapter</a></li><li id="intro">Second</li></ol>',
  '<p>Plain <a href="https://example.com/#fn1">1</a></p>',
]) {
  assert.ok(!/wc-note/.test(markFootnotes(html)), `left alone: ${html}`);
}

console.log(`ALL FOOTNOTE LOOK TESTS PASSED (${Object.keys(SITES).length} sites)`);
