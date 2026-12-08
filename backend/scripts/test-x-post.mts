// Tests services/x-post.ts on a small page built like X's own post page (seen 2026-12-08): the
// post in an <article> with a "text-lead" text box, a quoted post inside it, a reply below it,
// and the read-along blocks and narration that follow from the result.
// Run: node_modules/.bin/tsx scripts/test-x-post.mts
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { xPostContent, xPostTitle, xArticleTitle, isXPostHtml, isXPostUrl } from '../src/services/x-post.js';
import { extractContentElements } from '../src/services/llm-alignment.js';
import { buildNarrationIntro } from '../src/services/openai-tts.js';

const URL = 'https://x.com/SomeOne/status/111';
const page = `<html><head><meta property="og:title" content="Some One (@SomeOne) on X"></head><body><main>
<article>
  <div><a href="/SomeOne"><img alt="@SomeOne" src="https://pbs.twimg.com/profile_images/1/abc_normal.jpg"></a>
    <a href="/SomeOne"><span>Some One</span></a> <a href="/SomeOne"><span>@SomeOne</span></a>
    <img alt="Org" src="https://pbs.twimg.com/profile_images/2/org_normal.jpg"></div>
  <div class="text-lead whitespace-pre-wrap"><span>First paragraph with a <a href="https://t.co/x" title="https://example.com/long/path">example.com/long…</a> and <a href="/Other">@Other</a>.

Second paragraph, line one.
Line two.</span></div>
  <div><img alt="Image" src="https://pbs.twimg.com/media/PHOTO1?format=jpg&amp;name=large"></div>
  <div><div><a href="/quoted/status/222"></a><a href="/quoted"><span>Quoted Name</span></a> <a href="/quoted">@quoted</a>
    <a href="/quoted/status/222">Nov 25</a></div>
    <div class="text-body line-clamp-5 whitespace-pre-wrap">The quoted text.</div></div>
  <a href="/SomeOne/status/111">6:22 PM · Nov 25, 2026</a> <a href="/SomeOne/status/111"><div>10.6M</div><div>Views</div></a>
</article>
<article><a href="/replier/status/333">Nov 26</a><div class="text-body whitespace-pre-wrap">A reply that must stay out.</div></article>
</main></body></html>`;

const doc = new JSDOM(page, { url: URL }).window.document as unknown as Document;
const post = xPostContent(doc, URL);
assert.ok(post, 'the page is read as an X post');
const html = post.content.innerHTML;

// Author row: profile picture (the larger copy), name, handle. Not the organisation badge.
const row = post.content.querySelector('.x-post-author')!;
assert.equal(row.querySelector('img')?.getAttribute('src'), 'https://pbs.twimg.com/profile_images/1/abc_x96.jpg');
assert.equal(row.querySelector('strong')?.textContent, 'Some One');
assert.equal(row.querySelector('a')?.getAttribute('href'), 'https://x.com/SomeOne');
assert.equal(post.author, 'Some One');

// Paragraphs: a blank line splits, a single line break stays inside. Links keep the full
// address X puts in the title of a t.co link, and a mention links to the profile.
const paragraphs = Array.from(post.content.querySelectorAll(':scope > p:not([class])'));
assert.equal(paragraphs.length, 2);
assert.equal(paragraphs[0].querySelector('a')?.getAttribute('href'), 'https://example.com/long/path');
assert.equal(paragraphs[0].querySelectorAll('a')[1]?.getAttribute('href'), 'https://x.com/Other');
assert.equal(paragraphs[1].innerHTML, 'Second paragraph, line one.<br>Line two.');

// The photo, the quoted post as a tweet card, the time and views. The reply stays out.
assert.equal(post.content.querySelector('figure.x-post-media img')?.getAttribute('src'), 'https://pbs.twimg.com/media/PHOTO1?format=jpg&name=large');
const card = post.content.querySelector('blockquote.twitter-tweet')!;
assert.equal(card.querySelector('.tweet-author strong')?.textContent, 'Quoted Name');
assert.equal(card.querySelector('.tweet-footer a')?.getAttribute('href'), 'https://x.com/quoted/status/222');
assert.ok(card.textContent!.includes('The quoted text.'));
assert.equal(post.content.querySelector('.x-post-meta')?.textContent, '6:22 PM · Nov 25, 2026 · 10.6M views');
assert.ok(!html.includes('A reply that must stay out'));
assert.ok(post.content.textContent!.includes('@SomeOne\n\nFirst paragraph'), 'the plain text keeps the blocks apart');
assert.equal(post.publishedDate, '2026-11-25T18:22:00.000Z');

// Title: the first words, cut at a word, as the vault's "Tweet to admonition" makes it
assert.equal(post.title, 'First paragraph with a and @Other. Second paragraph, line');
assert.equal(xPostTitle('Short post.'), 'Short post');
assert.equal(xPostTitle('See https://example.com/a now'), 'See now');

// The read-along: no title block, the author row and the time line share the highlight of
// the blocks before them (they are not narrated)
assert.ok(isXPostHtml(html));
const types = extractContentElements(html, post.title, post.author, post.publishedDate, undefined, URL).map(e => e.type);
assert.deepEqual(types, ['meta', 'paragraph', 'paragraph', 'tweet']);

// The narration intro leaves the title out, so the post is not read twice at the start
const intro = buildNarrationIntro({ type: 'article', title: post.title, author: post.author, published_at: post.publishedDate, html_content: html }, 'full');
assert.ok(intro.startsWith('Written by Some One.'), intro);
assert.ok(buildNarrationIntro({ type: 'article', title: 'A normal article', html_content: '<p>Text</p>' }, 'full').startsWith('Title: A normal article.'));

// Other pages: an X Article goes to the normal reader under its own title, a page without
// the post gives null, and only status addresses count
const articlePage = new JSDOM('<html><body><h1>An X Article</h1><p class="font-article whitespace-pre-wrap">Body.</p></body></html>').window.document as unknown as Document;
assert.equal(xPostContent(articlePage, URL), null);
assert.equal(xArticleTitle(articlePage), 'An X Article');
assert.equal(xArticleTitle(doc), '');
assert.equal(xPostContent(new JSDOM('<html><body><p>Nothing</p></body></html>').window.document as unknown as Document, URL), null);
assert.ok(isXPostUrl('https://twitter.com/a_b/status/1?s=20'));
assert.ok(!isXPostUrl('https://x.com/a_b'));

console.log('test-x-post: all checks passed');
