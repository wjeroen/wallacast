// Tests services/x-post.ts on a small page built like X's own post page (seen 2026-12-08): the
// post in an <article> with a "text-lead" text box, a quoted post inside it, a reply below it,
// and the read-along blocks and narration that follow from the result. Then the same post and
// an X Article from FxTwitter's API (xStatusFromApi), and the check that x.com's "JavaScript is
// not available" page counts as a page without text. No network.
// Run: node_modules/.bin/tsx scripts/test-x-post.mts
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { xPostContent, xPostTitle, xArticleTitle, isXPostHtml, isXPostUrl, xStatusApis, xStatusFromAnswer, xStatusFromApi } from '../src/services/x-post.js';
import { asksForJavaScript } from '../src/services/article-fetcher.js';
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

// --- FxTwitter's API (xStatusFromApi), shaped like its answers of 2026-12-21 ---
assert.deepEqual(xStatusApis('https://x.com/SomeOne/status/111?s=20').map(a => a.url), ['https://api.fxtwitter.com/2/status/111', 'https://api.vxtwitter.com/SomeOne/status/111']);
assert.deepEqual(xStatusApis('https://example.com/a'), []);
const emptyDoc = () => new JSDOM('<!DOCTYPE html><html><head></head><body></body></html>').window.document as unknown as Document;

// A post with an emoji, a link, a mention, a hashtag and a photo link at the end. The photo
// facet's indices count code points, so they sit one place early: the link is found by its
// address instead.
const apiText = 'Read 🧵 https://t.co/AbC1 by @Other #AISafety\n\nNext paragraph. https://t.co/PiC2';
const apiPost = xStatusFromApi(emptyDoc(), {
  id: '444',
  raw_text: {
    text: apiText,
    facets: [
      { type: 'url', indices: [7, 25], original: 'https://t.co/AbC1', replacement: 'https://example.com/full/path', display: 'example.com/full…' },
      { type: 'media', indices: [63, 80], original: 'https://t.co/PiC2' },
    ],
  },
  author: { name: 'Some One', screen_name: 'SomeOne', avatar_url: 'https://pbs.twimg.com/profile_images/1/abc_200x200.jpg' },
  created_timestamp: Date.UTC(2026, 10, 25, 18, 22) / 1000,
  views: 10_735_434,
  media: { all: [{ type: 'photo', url: 'https://pbs.twimg.com/media/PHOTO1.jpg?name=orig' }, { type: 'video', url: 'https://video.twimg.com/v.mp4', thumbnail_url: 'https://pbs.twimg.com/amplify_video_thumb/9/img/still.jpg' }] },
  quote: {
    id: '222',
    raw_text: { text: 'The quoted text.' },
    author: { name: 'Quoted Name', screen_name: 'quoted' },
    created_timestamp: Date.UTC(2026, 10, 24) / 1000,
  },
})!;
assert.ok(apiPost, 'the API post is read');
const apiHtml = apiPost.content.innerHTML;
assert.ok(isXPostHtml(apiHtml), 'same author row as a post read from the page');
const apiParas = Array.from(apiPost.content.querySelectorAll(':scope > p:not([class])'));
assert.equal(apiParas.length, 2);
const apiLinks = Array.from(apiParas[0].querySelectorAll('a')).map(a => [a.getAttribute('href'), a.textContent]);
assert.deepEqual(apiLinks, [['https://example.com/full/path', 'example.com/full…'], ['https://x.com/Other', '@Other'], ['https://x.com/hashtag/AISafety', '#AISafety']]);
assert.equal(apiParas[1].textContent, 'Next paragraph.', 'the photo link is left out');
assert.deepEqual(Array.from(apiPost.content.querySelectorAll('figure.x-post-media img')).map(i => [i.getAttribute('src'), i.getAttribute('alt')]),
  [['https://pbs.twimg.com/media/PHOTO1.jpg?name=large', ''], ['https://pbs.twimg.com/amplify_video_thumb/9/img/still.jpg', 'Video still']]);
const apiCard = apiPost.content.querySelector('blockquote.twitter-tweet')!;
assert.equal(apiCard.querySelector('.tweet-author')?.textContent, 'Quoted Name @quoted');
assert.equal(apiCard.querySelector('.tweet-footer a')?.getAttribute('href'), 'https://x.com/quoted/status/222');
assert.equal(apiCard.querySelector('.tweet-footer a')?.textContent, 'Nov 24, 2026');
assert.equal(apiPost.content.querySelector('.x-post-meta')?.textContent, '6:22 PM · Nov 25, 2026 · 10.7M views');
assert.equal(apiPost.publishedDate, '2026-11-25T18:22:00.000Z');
assert.equal(apiPost.author, 'Some One');
assert.equal(apiPost.title, 'Read 🧵 by @Other #AISafety Next paragraph');
assert.equal(apiPost.leadImage, 'https://pbs.twimg.com/media/PHOTO1.jpg?name=large');

// vxTwitter, the second service: its own names, full web addresses in the text, no views. An X
// Article from it holds only the first lines, so it counts as no answer.
assert.equal(xStatusFromAnswer('FxTwitter', { code: 404, message: 'NOT_FOUND' }), null);
assert.equal(xStatusFromAnswer('FxTwitter', { code: 200, status: { id: '1', author: { screen_name: 'a' } } })?.id, '1');
assert.equal(xStatusFromAnswer('vxTwitter', { tweetID: '7', user_screen_name: 'a', text: 'x', article: { title: 'T', preview_text: 'First lines' } }), null);
const vx = xStatusFromAnswer('vxTwitter', {
  tweetID: '777', user_name: 'Vee Ex', user_screen_name: 'veeex', user_profile_image_url: 'https://pbs.twimg.com/profile_images/2/v_normal.jpg',
  text: 'See https://example.com/a/very/long/path/to/a/page (source). Ask @Other', date_epoch: Date.UTC(2026, 11, 16, 21, 12) / 1000,
  media_extended: [{ type: 'image', url: 'https://pbs.twimg.com/media/VXPHOTO.jpg', thumbnail_url: 'https://pbs.twimg.com/media/VXPHOTO.jpg' }],
  qrt: { tweetID: '888', user_name: 'Q', user_screen_name: 'q', text: 'Quoted.', date_epoch: Date.UTC(2026, 11, 15) / 1000, media_extended: [] },
})!;
const vxPost = xStatusFromApi(emptyDoc(), vx)!;
const vxLink = vxPost.content.querySelector('p:not([class]) a')!;
assert.equal(vxLink.getAttribute('href'), 'https://example.com/a/very/long/path/to/a/page');
assert.equal(vxLink.textContent, 'example.com/a/very/long/path/…');
assert.ok(vxPost.content.querySelector('p:not([class])')!.textContent!.endsWith('… (source). Ask @Other'), 'the bracket after the address stays text');
assert.equal(vxPost.content.querySelector('figure.x-post-media img')?.getAttribute('src'), 'https://pbs.twimg.com/media/VXPHOTO.jpg?name=large');
assert.equal(vxPost.content.querySelector('.x-post-avatar')?.getAttribute('src'), 'https://pbs.twimg.com/profile_images/2/v_x96.jpg');
assert.equal(vxPost.content.querySelector('.x-post-meta')?.textContent, '9:12 PM · Dec 16, 2026', 'no views from vxTwitter');
assert.equal(vxPost.content.querySelector('blockquote.twitter-tweet .tweet-footer a')?.getAttribute('href'), 'https://x.com/q/status/888');

// A long post: its photo facet points into the middle of the text, which must stay whole
const notePost = xStatusFromApi(emptyDoc(), {
  id: '555', raw_text: { text: 'The whole text stays.', facets: [{ type: 'media', indices: [4, 9], original: 'https://t.co/Gone' }] },
  author: { name: 'A', screen_name: 'a' },
})!;
assert.equal(notePost.content.querySelector('p:not([class])')?.textContent, 'The whole text stays.');
// Nothing to read, or no author: the caller fetches x.com itself
assert.equal(xStatusFromApi(emptyDoc(), { id: '1', raw_text: { text: ' ' }, author: { screen_name: 'a' } }), null);
assert.equal(xStatusFromApi(emptyDoc(), { id: '1', raw_text: { text: 'Text' } }), null);

// An X Article: its title, cover, headings, a list with a link and bold text, a picture
const art = xStatusFromApi(emptyDoc(), {
  id: '666',
  author: { name: 'Writer', screen_name: 'writer' },
  created_timestamp: Date.UTC(2026, 10, 26) / 1000,
  article: {
    title: 'A Long Article',
    created_at: '2026-11-26T16:54:57.000Z',
    cover_media: { media_id: 'c1', media_info: { __typename: 'ApiImage', original_img_url: 'https://pbs.twimg.com/media/COVER.jpg' } },
    content: {
      blocks: [
        { type: 'unstyled', text: 'First 🙂 paragraph with a link.', entityRanges: [{ offset: 25, length: 4, key: 0 }], inlineStyleRanges: [{ offset: 0, length: 5, style: 'Bold' }] },
        { type: 'header-one', text: 'A heading' },
        { type: 'ordered-list-item', text: 'One' },
        { type: 'ordered-list-item', text: 'Two' },
        { type: 'atomic', text: ' ', entityRanges: [{ offset: 0, length: 1, key: 1 }] },
        { type: 'unstyled', text: '' },
      ],
      entityMap: [
        { key: '0', value: { type: 'LINK', data: { url: 'https://example.com/' } } },
        { key: '1', value: { type: 'MEDIA', data: { mediaItems: [{ mediaId: 'm1' }] } } },
      ],
    },
    media_entities: [{ media_id: 'm1', media_info: { __typename: 'ApiImage', original_img_url: 'https://pbs.twimg.com/media/INLINE.jpg' } }],
  },
})!;
assert.equal(art.title, 'A Long Article');
assert.equal(art.author, 'Writer');
assert.equal(art.publishedDate, '2026-11-26T16:54:57.000Z');
assert.equal(art.leadImage, 'https://pbs.twimg.com/media/COVER.jpg');
assert.ok(!isXPostHtml(art.content.innerHTML), 'an X Article keeps its title: no author row');
assert.deepEqual(Array.from(art.content.children).map(el => el.tagName.toLowerCase()), ['figure', 'p', 'h2', 'ol', 'figure']);
assert.equal(art.content.querySelector('p')?.innerHTML, '<strong>First</strong> 🙂 paragraph with a <a href="https://example.com/">link</a>.', 'offsets count code points');
assert.equal(art.content.querySelectorAll('ol li').length, 2);
assert.equal(art.content.querySelectorAll('figure img')[1]?.getAttribute('src'), 'https://pbs.twimg.com/media/INLINE.jpg');

// x.com's answer to a fetch without a browser counts as a page without text, a normal page
// with a <noscript> note does not
const xShell = '<html><head><title>X</title></head><body><div class="errorContainer"><h1>JavaScript is not available.</h1><p>We’ve detected that JavaScript is disabled in this browser. Please enable JavaScript or switch to a supported browser to continue using x.com.</p><a href="https://help.x.com">Help Center</a></div></body></html>';
assert.ok(asksForJavaScript(xShell));
assert.ok(!asksForJavaScript(`<html><body><noscript>Please enable JavaScript.</noscript><p>${'Article text. '.repeat(200)}</p><p>This site works best when you enable JavaScript.</p></body></html>`));
assert.ok(!asksForJavaScript('<html><body><p>A short page about the JavaScript language.</p></body></html>'));

console.log('test-x-post: all checks passed');
