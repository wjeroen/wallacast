// Scratch test for highlights: the block rules (shared/highlights.ts), the backend's jsdom
// wrapper (services/highlights.ts), the transcript ranges, and ==text== in Copy content and
// the editor (shared/markdown.ts).
// Run from backend/:  npx tsx scripts/test-highlights.mts
// Not wired into any build.
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const hl = await import('../src/shared/highlights.ts');
const { setHtmlMarks, carryMarks, bookmarkTexts } = await import('../src/services/highlights.ts');
const md = await import('../src/shared/markdown.ts');
md.setHtmlParser(new new JSDOM('').window.DOMParser());

function root(html: string): HTMLElement {
  const el = new JSDOM('<!DOCTYPE html><body><div></div></body>').window.document.body.firstElementChild as HTMLElement;
  el.innerHTML = html;
  return el;
}

// ---- 1. which blocks count -------------------------------------------------------------
{
  const r = root(`
    <p>One   paragraph</p>
    <ul><li>Item <b>a</b></li><li>Item b<ul><li>Nested</li></ul></li></ul>
    <blockquote class="twitter-tweet"><p class="tweet-author"><strong>X</strong></p><p>Tweet body</p><p class="tweet-footer">link</p></blockquote>
    <p class="x-post-author">Someone</p>
    <figure><img src="a.png"></figure>
    <p>One paragraph</p>`);
  const texts = hl.markableBlocks(r).map((b) => hl.normalizeText(b.textContent || ''));
  assert.deepEqual(texts, ['One paragraph', 'Item a', 'Nested', 'Tweet body', 'One paragraph']);
  assert.deepEqual(hl.refsOf(hl.markableBlocks(r)).map((x) => x.n), [0, 0, 0, 0, 1]);
}
console.log('✅ blocks: innermost text blocks, metadata lines and images left out, equal texts numbered');

// ---- 2. marking, unmarking, what counts as marked --------------------------------------
{
  const r = root('<p>First <em>one</em></p><p>Second</p><p>First one</p>');
  assert.equal(hl.applyMarks(r, [{ text: 'First one', n: 1 }], true), 1);
  assert.equal(r.innerHTML, '<p>First <em>one</em></p><p>Second</p><p><mark>First one</mark></p>');
  assert.equal(hl.applyMarks(r, [{ text: 'First one', n: 1 }], true), 0, 'marking twice changes nothing');
  assert.equal(hl.applyMarks(r, [{ text: 'First one', n: 0 }], true), 1);
  assert.equal(r.innerHTML, '<p><mark>First <em>one</em></mark></p><p>Second</p><p><mark>First one</mark></p>');
  assert.deepEqual(hl.markedRefs(r), [{ text: 'First one', n: 0 }, { text: 'First one', n: 1 }]);
  assert.equal(hl.applyMarks(r, [{ text: 'First one', n: 0 }], false), 1);
  assert.equal(r.innerHTML, '<p>First <em>one</em></p><p>Second</p><p><mark>First one</mark></p>');

  const partial = root('<p>Some <mark>words</mark> marked</p><p><mark>All</mark> <mark>of it</mark></p>');
  const [a, b] = hl.markableBlocks(partial);
  assert.equal(hl.isBlockMarked(a), false, 'a few marked words are not a marked block');
  assert.equal(hl.isBlockMarked(b), true, 'two marks that cover all text are');
  hl.setBlockMarked(a, true);
  assert.equal(a.outerHTML, '<p><mark>Some words marked</mark></p>', 'marking a partly marked block makes one mark');
}
console.log('✅ marks: whole blocks, by text and number, partial marks from the editor handled');

// ---- 3. the backend wrapper keeps the rest of the HTML ---------------------------------
{
  const html = '<style>.katex{color:red}</style><p>Math &amp; text&nbsp;here</p><p>Other</p>';
  const out = setHtmlMarks(html, [{ text: 'Math & text here', n: 0 }], true);
  assert.equal(out.changed, 1);
  assert.equal(out.html, '<style>.katex{color:red}</style><p><mark>Math &amp; text&nbsp;here</mark></p><p>Other</p>');
  const same = setHtmlMarks(html, [{ text: 'Not there', n: 0 }], true);
  assert.equal(same.changed, 0);
  assert.equal(same.html, html, 'nothing changed: the very same string comes back');
}
console.log('✅ setHtmlMarks: a leading <style> stays, entities stay, unchanged text is not rewritten');

// ---- 4. a refetch keeps the marks of unchanged paragraphs ------------------------------
{
  const old = '<p><mark>Kept paragraph.</mark></p><p><mark>This one was edited.</mark></p><p>Plain</p>';
  const fresh = '<p>New intro</p><p>Kept paragraph.</p><p>This one was edited, a bit.</p><p>Plain</p>';
  const { html, carried } = carryMarks(old, fresh);
  assert.equal(carried, 1);
  assert.equal(html, '<p>New intro</p><p><mark>Kept paragraph.</mark></p><p>This one was edited, a bit.</p><p>Plain</p>');
  assert.equal(carryMarks('<p>no marks</p>', fresh).html, fresh);
  assert.equal(carryMarks(old, null).html, null, 'a missing new text stays missing');
}
console.log('✅ carryMarks: unchanged paragraphs keep their mark through a refetch, changed ones lose it');

// ---- 5. transcript ranges ---------------------------------------------------------------
{
  const w = (s: string) => s.split(' ').map((word, i) => ({ word: ' ' + word, start: i }));
  const words = w('A one. B two three. C four five six. D seven');
  //               0  1   2  3   4      5  6    7    8    9  10
  assert.deepEqual(hl.sentenceSpan(words, 6), [2, 8], 'previous sentence + current one to its full stop');
  assert.deepEqual(hl.sentenceSpan(words, 1), [0, 1], 'at the start: from the first word');
  assert.deepEqual(hl.sentenceSpan(words, 10), [5, 10], 'no full stop ahead: to the last word');
  const long = w(Array.from({ length: 200 }, (_, i) => `w${i}`).join(' '));
  assert.deepEqual(hl.sentenceSpan(long, 150), [70, 170], 'no full stops: 80 words back, 20 ahead');

  let ranges = hl.withRange([], { from: 10, to: 20 });
  ranges = hl.withRange(ranges, { from: 30, to: 40 });
  ranges = hl.withRange(ranges, { from: 18, to: 31 });
  assert.deepEqual(ranges, [{ from: 10, to: 40 }], 'overlapping marks become one');
  ranges = hl.withRange(ranges, { from: 50, to: 55 });
  assert.equal(hl.rangeIndexAt(ranges, 52), 1);
  assert.equal(hl.rangeIndexAt(ranges, 45), -1);
  assert.deepEqual(hl.withoutRangeAt(ranges, 12), [{ from: 50, to: 55 }]);
  assert.deepEqual(hl.cleanRanges('[{"from":5,"to":3},{"from":1,"to":2},"x"]'), [{ from: 1, to: 2 }]);
}
console.log('✅ ranges: sentence span with its limits, merge, find, remove, clean');

// ---- 6. ==text== in Copy content and the editor -----------------------------------------
{
  assert.equal(md.htmlToMarkdown('<p><mark>Marked <em>paragraph</em></mark></p><p>Plain</p>'), '==Marked *paragraph*==\n\nPlain');
  assert.equal(md.htmlToMarkdown('<p>Some <mark> words </mark>here</p>'), 'Some ==words== here');
  assert.equal(md.markdownToHtml('==Marked *paragraph*==\n\nPlain').trim(), '<p><mark>Marked <em>paragraph</em></mark></p>\n<p>Plain</p>');
  assert.equal(md.markdownToHtml('a == b == c').trim(), '<p>a == b == c</p>', 'spaced == is no highlight');
  assert.equal(md.markdownToHtml('`==code==`').trim(), '<p><code>==code==</code></p>', 'not inside code');
  const back = md.htmlToMarkdown(md.markdownToHtml('Text with ==a [link](https://x.y)== in it.'));
  assert.equal(back, 'Text with ==a [link](https://x.y)== in it.', 'round trip');

  const words = 'Hello there. This is marked. Not this.'.split(' ').map((word, i) => ({ word, start: i * 2, end: i * 2 + 1 }));
  const item = {
    id: 1, type: 'podcast_episode', title: 'T', transcript: 'x', transcript_words: words,
    highlights: [{ from: 4, to: 8 }], created_at: '2026-12-09T00:00:00Z',
  } as any;
  const out = md.contentToMarkdown(item, []);
  assert.ok(out.includes('Hello there. ==This is marked.== Not this.'), out);
}
console.log('✅ markdown: <mark> <-> ==text==, transcript marks in Copy content');

// ---- 7. the bookmarks the library's filter shows -----------------------------------------
{
  const html = '<p>Plain</p><p class="lead">\n<mark>One <em>two</em><br>three</mark></p><p>Some <mark>words</mark></p>'
    + '<p><mark class="site">Marked by the site</mark></p><ul><li><mark>Item</mark></li><li>Other</li></ul>'
    + '<ul><li><mark>Outer</mark><ul><li>Inner</li></ul></li></ul><table><tr><td><mark>Cell &amp; more</mark></td></tr></table>'
    + '<p><mark>Half</mark> marked</p><P><mark>Capital tag</mark></P>';
  assert.deepEqual(bookmarkTexts(html), ['One two three', 'Item', 'Cell & more', 'Capital tag']);
  assert.deepEqual(bookmarkTexts('<p>No marks</p>'), []);
  const article = '<h2>Title</h2><p>First.</p><blockquote><p>Quote.</p></blockquote><pre>a  b</pre>';
  const all = hl.refsOf(hl.markableBlocks(root(article)));
  assert.deepEqual(bookmarkTexts(setHtmlMarks(article, all, true).html), all.map((r) => r.text), 'every kind of block the button marks');
}
console.log('✅ bookmarks: whole marked blocks only, not the website\'s own marks');

console.log('\nAll highlight checks passed.');
