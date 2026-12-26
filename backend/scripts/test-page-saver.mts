// Checks the browser button that saves a page from the user's own browser (page-saver.ts)
// and the backend's side of it (browserPageAddress and the browserPage of fetchArticleContent).
// No network. What the button does on a page needs a real browser and is not tested here.
//
// Run from backend/:  npx tsx scripts/test-page-saver.mts
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { browserButton, unpackPage } from '../../frontend/src/page-saver.ts';
import { browserPageAddress, fetchArticleContent } from '../src/services/article-fetcher.ts';

const paragraph = 'A sentence of the story that is long enough to count as text. '.repeat(6);
const story = (inner: string, head = '') =>
  `<!DOCTYPE html><html><head><title>The story</title>${head}</head><body><article>${inner}</article></body></html>`;

// Its address
const button = browserButton('https://wallacast.example');
assert.ok(button.startsWith('javascript:') && !/\n/.test(button), 'one line, so it can be pasted as an address');
const program = decodeURIComponent(button.slice('javascript:'.length));
assert.doesNotThrow(() => new Function(program), 'the joined lines are a valid program');
assert.ok(program.includes('x="https://wallacast.example"+\'/share#page=\''), 'it opens this Wallacast');

// What it sends
const pack = (value: unknown) => gzipSync(JSON.stringify(value)).toString('base64url');
const page = { url: 'https://news.example/a?b=1', html: story(`<p>Één café, "quotes" and 日本 ${paragraph}</p>`) };
assert.deepEqual(await unpackPage(pack(page)), page, 'a page survives the packing');
await assert.rejects(unpackPage(pack(page).slice(0, -30)), 'a cut address is refused');
await assert.rejects(unpackPage(pack({ url: 'javascript:alert(1)', html: 'x' })), 'only web addresses');
await assert.rejects(unpackPage(pack({ url: page.url })), 'a page without text is refused');

// The address it is stored under
const original = 'https://www.wsj.com/tech/ai/x-55';
const at = (url: string, html = story('')) => browserPageAddress({ url, html });
assert.equal(at(page.url), page.url, 'a normal page: its own address');
assert.equal(at(`https://archive.ph/20261004133526/${original}`), original, 'the address of a copy holds the original');
assert.equal(at('https://archive.ph/KQGCS', story('', `<link rel="canonical" href="https://archive.ph/2026.10.04-133526/${original}">`)), original, 'a short link: from the canonical link');
assert.equal(at('https://archive.ph/KQGCS', `<form><input name="q" value="${original}"></form><div id="CONTENT"><input value="https://other.example/"></div>`), original, "a short link: from archive.ph's bar, not from the copy");
assert.equal(at('https://archive.ph/KQGCS'), 'https://archive.ph/KQGCS', 'nothing found: the archive link');

// Reading it
const plain = await fetchArticleContent(page.url, () => {}, page);
assert.equal(plain.title, 'The story');
assert.ok(plain.content.includes('Één café'), 'the text of the page is used, nothing is fetched');
const copy = await fetchArticleContent(original, () => {}, {
  url: 'https://archive.ph/KQGCS',
  html: `<html><head><title>Copy</title></head><body><div id="CONTENT"><article><div style="color:red">${paragraph}</div><div>${paragraph}</div></article></div></body></html>`,
});
assert.equal((copy.cleaned_html!.match(/<p>/g) || []).length, 2, 'an archive.ph copy gets its paragraphs back');
await assert.rejects(
  fetchArticleContent(original, () => {}, { url: original, html: '<title>Just a moment...</title><p>Checking your browser before you can go on to the site.</p>' }),
  /shows no article/, 'a bot check is refused');
await assert.rejects(
  fetchArticleContent(original, () => {}, {
    url: original,
    html: story(`<p>${paragraph}</p>`, '<script type="application/ld+json">{"hasPart":{"isAccessibleForFree":false,"cssSelector":".paywall"}}</script>'),
  }),
  /only a preview/, 'a page whose paid part is missing is refused');

console.log('ALL PAGE-SAVER TESTS PASSED');
