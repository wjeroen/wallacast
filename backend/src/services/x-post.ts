/**
 * An X post, read into the shape of an article: an author row (profile picture, name,
 * handle), the text in its paragraphs, the photos, the quoted post as a tweet card, and a line
 * with the time and views. The Content tab, the read-along, the narration and Copy content
 * then treat the post like any article. Before this, Wallacast stored X's own page markup:
 * boxes inside boxes with the text in one <div>, so the read-along found no paragraph in it.
 *
 * Two sources give the same result (buildXPost):
 *  - A post service (xStatusFromApi): FxTwitter's API, else vxTwitter's (xStatusApis), the
 *    first choice. Since 2026-12 (first seen on 21/12) x.com answers a fetch without a browser
 *    with its "JavaScript is not available" page, which holds no post. FxTwitter also brings an
 *    X Article (a long post with its own title) as blocks, which become headings, paragraphs,
 *    lists and pictures under the article's title.
 *  - X's own post page (xPostContent), when both services fail. X answered a plain fetch with the
 *    post page already built until 2026-12-18. The post shown large is the one in the
 *    address: its text box has the class "text-lead", replies below it have "text-body". A
 *    quoted post sits inside the post's own <article>, with a link to its own status. An X
 *    Article on that page is left to the normal reader.
 *
 * The look follows the vault's "Tweet to admonition" command, without its admonition: the
 * app's own styles draw it (`.x-post` in App.css). Each reader returns null for anything it
 * cannot read, so the normal reader takes the page.
 */

export interface XPost {
  content: HTMLElement;
  /** The first words of the post (see xPostTitle), or an X Article's own title */
  title?: string;
  author?: string;
  publishedDate?: string;
  /** The item's picture: the post's first photo, or an X Article's cover (API only) */
  leadImage?: string;
}

/** What one post is made of, read from X's page or from the API */
interface XPostParts {
  /** The handle as the author row shows it, without the "@" */
  handle: string;
  name: string;
  avatarSrc: string;
  /** True when the post has a text box (the page) or text (the API) */
  hasText: boolean;
  paragraphs: HTMLElement[];
  /** Photos and video stills, in order */
  media: string[];
  quote: XQuoteParts | null;
  /** "6:22 PM · Nov 25, 2026", or "" */
  stampText: string;
  /** "10.6M", or "" */
  viewsText: string;
}

interface XQuoteParts {
  name: string;
  /** "@handle" */
  handleShown: string;
  paragraphs: HTMLElement[];
  media: string[];
  statusUrl: string;
  /** The footer link's text: the quoted post's date, or "" for "View on X" */
  linkText: string;
}

/** The longest title made from a post's first words, as in the vault's "Tweet to admonition" */
const TITLE_CHARS = 60;

const RE_STATUS_URL = /^https?:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\/([A-Za-z0-9_]{1,15})\/status\/(\d+)/i;
// "6:22 PM · Nov 25, 2026", also inside "Last edited 4:30 PM · Nov 10, 2026"
const RE_STAMP = /(\d{1,2}):(\d{2})\s*([AP]M)\s*·\s*([A-Z][a-z]{2}) (\d{1,2}), (\d{4})/;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const RE_MEDIA = /^https:\/\/pbs\.twimg\.com\/(?:media|amplify_video_thumb|ext_tw_video_thumb|tweet_video_thumb)\//;
const TEXT_BOX = '[class*="whitespace-pre-wrap"]';

export function isXPostUrl(url: string): boolean {
  return RE_STATUS_URL.test(url);
}

// HTML that xPostContent made, known by its author row. The post view, the read-along and the
// narration leave such a post's title out. It lives in the format.ts shared with the frontend.
export { isXPostHtml } from '../shared/format.js';

/**
 * A post's first words as its title, the rule of the vault's "Tweet to admonition": links
 * left out, at most 60 characters, cut at a word, without trailing punctuation.
 */
export function xPostTitle(text: string): string {
  let t = text.replace(/https?:\/\/\S+/g, ' ').replace(/\s+/g, ' ').trim();
  if (t.length > TITLE_CHARS) {
    const cut = t.slice(0, TITLE_CHARS + 1);
    const space = cut.lastIndexOf(' ');
    t = space > 0 ? cut.slice(0, space) : t.slice(0, TITLE_CHARS);
  }
  return t.replace(/[\s.,;:!?'"\u201c\u201d\u2018\u2019(\u2026\-\u2013\u2014]+$/, '').trim();
}

/** An X Article's own title (a long post with a title and a cover), or "" for any other page */
export function xArticleTitle(doc: Document): string {
  if (!doc.querySelector('p[class*="font-article"]')) return '';
  return (doc.querySelector('h1')?.textContent || '').replace(/\s+/g, ' ').trim();
}

/** The path of a link on the page, lowercased, without the host: "/darioamodei/status/1" */
function linkPath(a: Element): string {
  const href = a.getAttribute('href') || '';
  try { return new URL(href, 'https://x.com').pathname.toLowerCase().replace(/\/+$/, ''); } catch { return ''; }
}

/** The status a link points to, as "handle/id", or "" */
function statusOf(a: Element): string {
  const m = linkPath(a).match(/^\/([a-z0-9_]{1,15})\/status\/(\d+)/);
  return m ? `${m[1]}/${m[2]}` : '';
}

/** The post's time as an ISO date, read as UTC like the clipper and the vault command do */
function isoFromStamp(stamp: string): string | undefined {
  const m = stamp.match(RE_STAMP);
  if (!m) return undefined;
  const month = MONTHS.indexOf(m[4]);
  if (month < 0) return undefined;
  const hours = (Number(m[1]) % 12) + (m[3] === 'PM' ? 12 : 0);
  return new Date(Date.UTC(Number(m[6]), month, Number(m[5]), hours, Number(m[2]))).toISOString();
}

/**
 * The text of a post's text box as paragraphs: a blank line starts a new paragraph, a single
 * line break stays a <br>. Links keep their address (the full one X keeps in the title of a
 * shortened t.co link), @mentions become links to the profile, emoji pictures their own text.
 */
function paragraphsOf(doc: Document, box: Element): HTMLElement[] {
  const paragraphs: HTMLElement[] = [];
  let current = doc.createElement('p');
  const flush = () => {
    while (current.lastChild && current.lastChild.nodeName === 'BR') current.lastChild.remove();
    if ((current.textContent || '').trim()) paragraphs.push(current);
    current = doc.createElement('p');
  };
  const addText = (text: string) => {
    text.split(/(\n)/).forEach(part => {
      if (part === '\n') {
        // Two breaks in a row end the paragraph, one is a line break inside it
        if (current.lastChild && current.lastChild.nodeName === 'BR') { current.lastChild.remove(); flush(); }
        else if ((current.textContent || '').trim()) current.appendChild(doc.createElement('br'));
      } else if (part) {
        current.appendChild(doc.createTextNode(part));
      }
    });
  };
  const walk = (node: Node) => {
    node.childNodes.forEach(child => {
      if (child.nodeType === 3) { addText(child.textContent || ''); return; }
      if (child.nodeType !== 1) return;
      const el = child as Element;
      const tag = el.tagName.toLowerCase();
      if (tag === 'br') { addText('\n'); return; }
      if (tag === 'img') { addText(el.getAttribute('alt') || ''); return; }
      if (tag === 'a') {
        const title = el.getAttribute('title') || '';
        const href = /^https?:\/\//.test(title) ? title : (() => {
          try { return new URL(el.getAttribute('href') || '', 'https://x.com').toString(); } catch { return ''; }
        })();
        const text = (el.textContent || '').trim();
        if (!text) return;
        if (!href) { addText(text); return; }
        const link = doc.createElement('a');
        link.setAttribute('href', href);
        link.textContent = text;
        current.appendChild(link);
        return;
      }
      walk(el);
    });
  };
  walk(box);
  flush();
  return paragraphs;
}

/** A profile name in a post's header: the link to the profile whose text is not the @handle */
function nameIn(scope: Element, handle: string): string {
  for (const a of Array.from(scope.querySelectorAll('a'))) {
    if (linkPath(a) !== `/${handle.toLowerCase()}`) continue;
    const text = (a.textContent || '').replace(/\s+/g, ' ').trim();
    if (text && !text.startsWith('@')) return text;
  }
  return '';
}

/** Photos and video stills of a post, not those of a quoted post inside it */
function mediaIn(scope: Element, skip: Element | null): string[] {
  const seen = new Set<string>();
  return Array.from(scope.querySelectorAll('img'))
    .filter(img => !(skip && skip.contains(img)))
    .map(img => img.getAttribute('src') || '')
    .filter(src => RE_MEDIA.test(src) && !seen.has(src.split('?')[0]) && seen.add(src.split('?')[0]));
}

/** A post read from X's own page (see the top of this file), or null */
export function xPostContent(doc: Document, url: string): XPost | null {
  const m = url.match(RE_STATUS_URL);
  if (!m) return null;
  const handle = m[1];
  const self = `${handle.toLowerCase()}/${m[2]}`;
  const statusUrl = `https://x.com/${handle}/status/${m[2]}`;

  // An X Article: the normal reader keeps its title, headings and paragraphs
  if (doc.querySelector('p[class*="font-article"]')) return null;

  // The post itself: the first <article> with a large text box (or a link to its own status
  // for a post without text) whose links reach this status
  const articles = Array.from(doc.querySelectorAll('article'));
  const linksHere = (a: Element) => Array.from(a.querySelectorAll('a')).some(link => statusOf(link) === self);
  const main = articles.find(a => a.querySelector(`[class*="text-lead"]${TEXT_BOX}`) && linksHere(a))
    || articles.find(a => linksHere(a));
  if (!main) return null;
  const textBox = main.querySelector(`[class*="text-lead"]${TEXT_BOX}`);

  // A quoted post: another text box inside the post, in a box with a link to another status
  let quote: Element | null = null;
  let quoteStatus = '';
  const otherBox = Array.from(main.querySelectorAll(TEXT_BOX)).find(box => box !== textBox && !(textBox && box.contains(textBox)));
  if (otherBox) {
    for (let el: Element | null = otherBox.parentElement; el && el !== main; el = el.parentElement) {
      if (textBox && el.contains(textBox)) break;
      const link = Array.from(el.querySelectorAll('a')).map(statusOf).find(s => s && s !== self);
      if (link) { quote = el; quoteStatus = link; break; }
    }
  }

  // Author: name and profile picture
  const name = nameIn(main, handle);
  const avatarImg = Array.from(main.querySelectorAll('img[src*="profile_images"]'))
    .find(img => !(quote && quote.contains(img)) && (img.getAttribute('alt') || '').toLowerCase() === `@${handle.toLowerCase()}`)
    || Array.from(main.querySelectorAll('img[src*="profile_images"]')).find(img => !(quote && quote.contains(img)));

  // The quoted post: name, handle as shown, text, photos, and the link to it
  let quoteParts: XQuoteParts | null = null;
  if (quote && otherBox) {
    const [qHandle, qId] = quoteStatus.split('/');
    const qLink = Array.from(quote.querySelectorAll('a')).find(a => statusOf(a) === quoteStatus && (a.textContent || '').trim());
    const qHandleShown = Array.from(quote.querySelectorAll('a')).map(a => (a.textContent || '').trim()).find(t => t.toLowerCase() === `@${qHandle}`) || `@${qHandle}`;
    quoteParts = {
      name: nameIn(quote, qHandle),
      handleShown: qHandleShown,
      paragraphs: paragraphsOf(doc, otherBox),
      media: mediaIn(quote, null),
      statusUrl: `https://x.com/${qHandleShown.slice(1)}/status/${qId}`,
      linkText: (qLink?.textContent || '').trim(),
    };
  }

  // Time and views: the links to the post's own status
  const ownLinks = Array.from(main.querySelectorAll('a')).filter(a => !(quote && quote.contains(a)) && statusOf(a) === self);
  const stampText = ownLinks.map(a => (a.textContent || '').match(RE_STAMP)?.[0] || '').find(Boolean) || '';
  const viewsText = ownLinks.map(a => (a.textContent || '').replace(/\s+/g, '').match(/^([\d.,]+[KMB]?)Views?$/i)?.[1] || '').find(Boolean) || '';

  const post = buildXPost(doc, statusUrl, {
    handle,
    name,
    avatarSrc: avatarImg?.getAttribute('src') || '',
    hasText: !!textBox,
    paragraphs: textBox ? paragraphsOf(doc, textBox) : [],
    media: mediaIn(main, quote),
    quote: quoteParts,
    stampText,
    viewsText,
  });
  if (post) post.publishedDate = isoFromStamp(stampText);
  return post;
}

/**
 * The post in the shape of an article: author row, paragraphs, photos, the quoted post as a
 * tweet card, and the time line. Null when the post has no text, photo or quoted post.
 */
function buildXPost(doc: Document, statusUrl: string, parts: XPostParts): XPost | null {
  const { handle, name, quote } = parts;
  const content = doc.createElement('div');
  content.className = 'x-post';

  // Author row: profile picture (the larger copy), name, handle
  const authorRow = doc.createElement('p');
  authorRow.className = 'x-post-author';
  const avatarSrc = parts.avatarSrc;
  if (avatarSrc) {
    const img = doc.createElement('img');
    img.className = 'x-post-avatar';
    img.setAttribute('src', avatarSrc.replace(/_normal(\.\w+)$/, '_x96$1'));
    img.setAttribute('alt', '');
    authorRow.appendChild(img);
    authorRow.appendChild(doc.createTextNode(' '));
  }
  if (name) {
    const strong = doc.createElement('strong');
    strong.textContent = name;
    authorRow.appendChild(strong);
    authorRow.appendChild(doc.createTextNode(' '));
  }
  const profile = doc.createElement('a');
  profile.className = 'x-post-handle';
  profile.setAttribute('href', `https://x.com/${handle}`);
  profile.textContent = `@${handle}`;
  authorRow.appendChild(profile);
  content.appendChild(authorRow);

  // The text, then the photos
  parts.paragraphs.forEach(p => content.appendChild(p));
  for (const src of parts.media) {
    const figure = doc.createElement('figure');
    figure.className = 'x-post-media';
    const img = doc.createElement('img');
    img.setAttribute('src', src);
    img.setAttribute('alt', /video_thumb/.test(src) ? 'Video still' : '');
    figure.appendChild(img);
    content.appendChild(figure);
  }

  // The quoted post, as the tweet card the reader and the narration already know
  if (quote) {
    const card = doc.createElement('blockquote');
    card.className = 'twitter-tweet';
    const author = doc.createElement('p');
    author.className = 'tweet-author';
    if (quote.name) {
      const strong = doc.createElement('strong');
      strong.textContent = quote.name;
      author.appendChild(strong);
      author.appendChild(doc.createTextNode(' '));
    }
    const span = doc.createElement('span');
    span.className = 'tweet-handle';
    span.textContent = quote.handleShown;
    author.appendChild(span);
    card.appendChild(author);
    quote.paragraphs.forEach(p => card.appendChild(p));
    for (const src of quote.media) {
      const img = doc.createElement('img');
      img.className = 'tweet-photo';
      img.setAttribute('src', src);
      img.setAttribute('alt', '');
      card.appendChild(img);
    }
    const footer = doc.createElement('p');
    footer.className = 'tweet-footer';
    const a = doc.createElement('a');
    a.setAttribute('href', quote.statusUrl);
    a.textContent = quote.linkText || 'View on X';
    footer.appendChild(a);
    card.appendChild(footer);
    content.appendChild(card);
  }

  // Time and views, the time linking to the post
  if (parts.stampText || parts.viewsText) {
    const meta = doc.createElement('p');
    meta.className = 'x-post-meta';
    const time = doc.createElement('a');
    time.setAttribute('href', statusUrl);
    time.textContent = parts.stampText || 'View on X';
    meta.appendChild(time);
    if (parts.viewsText) meta.appendChild(doc.createTextNode(` · ${parts.viewsText} views`));
    content.appendChild(meta);
  }

  // Nothing read: the normal reader takes the page
  if (!parts.hasText && parts.media.length === 0 && !quote) return null;
  // A blank line between the blocks, as a page's own markup has, so the item's plain text
  // (search, summaries) keeps its paragraphs apart instead of running them together
  Array.from(content.children).forEach(child => content.insertBefore(doc.createTextNode('\n\n'), child));
  // The title's words: the text without its web links, as the vault command reads a post's
  // text with its links left out. @mentions and #hashtags stay.
  const words = Array.from(content.children)
    .filter(el => el.tagName === 'P' && !el.className)
    .map(el => {
      const copy = el.cloneNode(true) as Element;
      copy.querySelectorAll('a').forEach(a => { if (!/^[@#]/.test((a.textContent || '').trim())) a.remove(); });
      return copy.textContent || '';
    })
    .join(' ');
  return { content, title: xPostTitle(words) || undefined, author: name || undefined };
}

// --- FxTwitter's API ---

/**
 * The fields of FxTwitter's API v2 answer (`GET https://api.fxtwitter.com/2/status/<id>`,
 * `{ code, status }`) that are read here. The full schema is in FxEmbed's
 * docs/specs/fxtwitter-openapi.json.
 */
export interface FxStatus {
  id: string;
  url?: string;
  text?: string;
  raw_text?: {
    text: string;
    /** Links, mentions, hashtags, bold and photo links. `original` is the t.co address in the text. */
    facets?: { type: string; indices?: [number, number]; replacement?: string; display?: string; original?: string }[];
  };
  author?: { name?: string; screen_name?: string; avatar_url?: string };
  /** Seconds since 1970 */
  created_timestamp?: number;
  views?: number | null;
  media?: {
    all?: { type: string; url?: string; thumbnail_url?: string }[];
    photos?: { url?: string }[];
    videos?: { thumbnail_url?: string }[];
  } | null;
  /** The quoted post, or a tombstone without an author when it is gone */
  quote?: FxStatus | null;
  article?: FxArticle | null;
}

interface FxMedia {
  media_id?: string;
  media_info?: { __typename?: string; original_img_url?: string };
}

/** An X Article: its blocks are Draft.js raw content */
interface FxArticle {
  title?: string;
  created_at?: string;
  cover_media?: FxMedia | null;
  content?: {
    blocks?: DraftBlock[];
    /** An array of { key, value } (FxTwitter), or an object by key (plain Draft.js) */
    entityMap?: { key: string; value: DraftEntity }[] | Record<string, DraftEntity>;
  };
  media_entities?: FxMedia[];
}

interface DraftBlock {
  type: string;
  text: string;
  /** Offsets count characters (code points), as Draft.js stores them */
  inlineStyleRanges?: { offset: number; length: number; style: string }[];
  entityRanges?: { offset: number; length: number; key: number | string }[];
}

interface DraftEntity {
  type: string;
  data?: { url?: string; mediaItems?: { mediaId?: string }[]; tweetId?: string; markdown?: string };
}

/**
 * The services asked for an X status, in order, as the vault's "Tweet to admonition" asks them:
 * FxTwitter's API v2, then vxTwitter's. Both are open-source services that read X for link
 * previews. Only the handle and the post's number are sent. Empty for any other address.
 */
export function xStatusApis(url: string): { name: 'FxTwitter' | 'vxTwitter'; url: string }[] {
  const m = url.match(RE_STATUS_URL);
  if (!m) return [];
  return [
    { name: 'FxTwitter', url: `https://api.fxtwitter.com/2/status/${m[2]}` },
    { name: 'vxTwitter', url: `https://api.vxtwitter.com/${m[1]}/status/${m[2]}` },
  ];
}

/**
 * A service's answer as a status, or null when it holds no post. FxTwitter answers
 * `{ code, status }`. vxTwitter answers the post itself with other names, and without views:
 * its text has the full web addresses (a long post can lose its links) and no photo links. Of
 * an X Article, vxTwitter gives only the title and the first lines, so that answer counts as
 * none: a part of an article is never stored as the article.
 */
export function xStatusFromAnswer(service: 'FxTwitter' | 'vxTwitter', data: any): FxStatus | null {
  if (service === 'FxTwitter') {
    const status = data?.status;
    return status?.id && status?.author?.screen_name ? status as FxStatus : null;
  }
  return fromVxTwitter(data);
}

function fromVxTwitter(d: any): FxStatus | null {
  if (!d?.tweetID || !d?.user_screen_name || d.article) return null;
  return {
    id: String(d.tweetID),
    raw_text: { text: String(d.text || '') },
    author: { name: d.user_name || '', screen_name: d.user_screen_name, avatar_url: d.user_profile_image_url || '' },
    created_timestamp: typeof d.date_epoch === 'number' ? d.date_epoch : undefined,
    views: null,
    media: {
      all: (Array.isArray(d.media_extended) ? d.media_extended : []).map((m: any) => (
        m?.type === 'image' ? { type: 'photo', url: m.url } : { type: 'video', thumbnail_url: m?.thumbnail_url }
      )),
    },
    quote: d.qrt ? fromVxTwitter(d.qrt) : null,
  };
}

/** "6:22 PM · Nov 25, 2026" in UTC, the way X's page showed the time to Wallacast's server */
function stampOf(seconds: number): string {
  const d = new Date(seconds * 1000);
  const h = d.getUTCHours();
  const minutes = String(d.getUTCMinutes()).padStart(2, '0');
  return `${h % 12 || 12}:${minutes} ${h < 12 ? 'AM' : 'PM'} · ${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`;
}

/** "Nov 25, 2026" in UTC */
function dateOf(seconds: number): string {
  const d = new Date(seconds * 1000);
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`;
}

/** A view count as X shows it: 950, 58.9K, 160K, 10.7M */
function viewsOf(views: number | null | undefined): string {
  if (typeof views !== 'number' || !(views >= 0)) return '';
  return new Intl.NumberFormat('en-US', { notation: 'compact', maximumSignificantDigits: 3 }).format(views);
}

/** A web address the way X shows it: without "https://" and "www.", cut after 30 characters */
function shortAddress(url: string): string {
  const bare = url.replace(/^https?:\/\/(www\.)?/i, '');
  return bare.length > 30 ? `${bare.slice(0, 29)}\u2026` : bare;
}

/**
 * A status's text as paragraphs: links with their full address (the short form X shows as
 * their text), mentions and hashtags as links, and the t.co links of photos and videos left
 * out. The text box goes through paragraphsOf, like the page's text box.
 *
 * The facets' indices are not used: on a post with an emoji they count code points, not the
 * UTF-16 units the API's schema names (seen 2026-12-21), and on a long post the photo facet
 * points into the middle of the text. Each t.co link is found by its own address instead.
 */
function apiParagraphs(doc: Document, status: FxStatus): HTMLElement[] {
  const text = (status.raw_text?.text ?? status.text ?? '').trim();
  if (!text) return [];
  const facets = status.raw_text?.facets || [];
  const box = doc.createElement('div');
  // Plain text, with @mentions and #hashtags as links to X
  const addText = (part: string) => {
    let at = 0;
    for (const m of part.matchAll(/(^|[^\w@#])([@#])(\w{1,50})/g)) {
      const start = (m.index ?? 0) + m[1].length;
      // X links a handle of at most 15 characters, and a hashtag with at least one letter
      if (m[2] === '@' ? m[3].length > 15 : !/[A-Za-z_]/.test(m[3])) continue;
      box.appendChild(doc.createTextNode(part.slice(at, start)));
      const a = doc.createElement('a');
      a.setAttribute('href', m[2] === '@' ? `https://x.com/${m[3]}` : `https://x.com/hashtag/${encodeURIComponent(m[3])}`);
      a.textContent = `${m[2]}${m[3]}`;
      box.appendChild(a);
      at = start + 1 + m[3].length;
    }
    box.appendChild(doc.createTextNode(part.slice(at)));
  };
  let at = 0;
  for (const m of text.matchAll(/https?:\/\/\S+/g)) {
    const start = m.index ?? 0;
    // A full address (vxTwitter writes them out) ends before closing punctuation
    const address = /^https?:\/\/t\.co\//.test(m[0]) ? m[0].match(/^https?:\/\/t\.co\/\w+/)![0] : m[0].replace(/[).,!?;:'"\u2019\u201d]+$/, '');
    const facet = facets.find(f => f.original === address);
    let before = text.slice(at, start);
    if (facet?.type === 'media') {
      // The photo or video itself shows below the text
      before = before.replace(/[ \t]+$/, '');
      addText(before);
    } else {
      addText(before);
      const a = doc.createElement('a');
      // paragraphsOf takes a link's full address from its title, as on X's page
      a.setAttribute('href', address);
      const full = facet?.replacement || (/^https?:\/\/t\.co\//.test(address) ? '' : address);
      if (full) a.setAttribute('title', full);
      a.textContent = facet?.display || (full ? shortAddress(full) : address);
      box.appendChild(a);
    }
    at = start + address.length;
  }
  addText(text.slice(at));
  return paragraphsOf(doc, box);
}

/** The photos and video stills of a status, in their order */
function apiMedia(status: FxStatus): string[] {
  const m = status.media;
  if (!m) return [];
  const all = m.all && m.all.length > 0
    ? m.all.map(x => (x.type === 'photo' ? x.url : x.thumbnail_url) || '')
    : [...(m.photos || []).map(p => p.url || ''), ...(m.videos || []).map(v => v.thumbnail_url || '')];
  const seen = new Set<string>();
  return all
    // The large copy, as X's page showed it: the original can be a PNG of several MB
    .map(src => /^https:\/\/pbs\.twimg\.com\/media\/[^?]+$/.test(src) ? `${src}?name=large` : src.replace(/([?&])name=orig\b/, '$1name=large'))
    .filter(src => RE_MEDIA.test(src) && !seen.has(src.split('?')[0]) && seen.add(src.split('?')[0]));
}

/** A status from FxTwitter's API (see the top of this file): a post, or an X Article. Null when it holds nothing to read. */
export function xStatusFromApi(doc: Document, status: FxStatus): XPost | null {
  const handle = status.author?.screen_name || '';
  if (!handle || !status.id) return null;
  if (status.article?.content?.blocks?.length) return xArticleFromApi(doc, status, status.article);
  const statusUrl = `https://x.com/${handle}/status/${status.id}`;
  const q = status.quote;
  const quote: XQuoteParts | null = q?.author?.screen_name && q.id
    ? {
        name: q.author.name || '',
        handleShown: `@${q.author.screen_name}`,
        paragraphs: apiParagraphs(doc, q),
        media: apiMedia(q),
        statusUrl: `https://x.com/${q.author.screen_name}/status/${q.id}`,
        linkText: q.created_timestamp ? dateOf(q.created_timestamp) : '',
      }
    : null;
  const paragraphs = apiParagraphs(doc, status);
  const media = apiMedia(status);
  const post = buildXPost(doc, statusUrl, {
    handle,
    name: status.author?.name || '',
    avatarSrc: status.author?.avatar_url || '',
    hasText: paragraphs.length > 0,
    paragraphs,
    media,
    quote,
    stampText: status.created_timestamp ? stampOf(status.created_timestamp) : '',
    viewsText: viewsOf(status.views),
  });
  if (!post) return null;
  if (status.created_timestamp) post.publishedDate = new Date(status.created_timestamp * 1000).toISOString();
  if (media[0]) post.leadImage = media[0];
  return post;
}

/** A picture of an X Article (its cover, or one in its text), or "" */
function articleImage(media: FxMedia | null | undefined): string {
  const info = media?.media_info;
  const src = info?.__typename === 'ApiImage' ? info.original_img_url || '' : '';
  return /^https:\/\//.test(src) ? src : '';
}

/**
 * An X Article as an article under its own title: the cover, then its blocks as headings,
 * paragraphs, lists, quotes, code and pictures. No author row, so the title shows and is read.
 */
function xArticleFromApi(doc: Document, status: FxStatus, article: FxArticle): XPost | null {
  const content = doc.createElement('div');
  const entityMap = article.content?.entityMap || [];
  const entityOf = (key: number | string): DraftEntity | undefined => Array.isArray(entityMap)
    ? entityMap.find(e => String(e.key) === String(key))?.value
    : entityMap[String(key)];
  const figure = (src: string) => {
    const fig = doc.createElement('figure');
    const img = doc.createElement('img');
    img.setAttribute('src', src);
    img.setAttribute('alt', '');
    fig.appendChild(img);
    return fig;
  };

  const cover = articleImage(article.cover_media);
  if (cover) content.appendChild(figure(cover));

  let list: HTMLElement | null = null;
  for (const block of article.content?.blocks || []) {
    const listTag = block.type === 'unordered-list-item' ? 'ul' : block.type === 'ordered-list-item' ? 'ol' : '';
    if (!listTag) list = null;
    if (block.type === 'atomic') {
      // A picture, a divider, an embedded post or a code block, each an entity of the block
      for (const range of block.entityRanges || []) {
        const entity = entityOf(range.key);
        if (entity?.type === 'MEDIA') {
          const id = entity.data?.mediaItems?.[0]?.mediaId;
          const src = articleImage((article.media_entities || []).find(m => m.media_id === id));
          if (src) content.appendChild(figure(src));
        } else if (entity?.type === 'DIVIDER') {
          content.appendChild(doc.createElement('hr'));
        } else if (entity?.type === 'TWEET' && /^\d+$/.test(entity.data?.tweetId || '')) {
          const p = doc.createElement('p');
          const a = doc.createElement('a');
          a.setAttribute('href', `https://x.com/i/status/${entity.data!.tweetId}`);
          a.textContent = 'Post on X';
          p.appendChild(a);
          content.appendChild(p);
        } else if (entity?.type === 'MARKDOWN' && entity.data?.markdown) {
          const pre = doc.createElement('pre');
          const code = doc.createElement('code');
          code.textContent = entity.data.markdown.replace(/^```[^\n]*\n?/, '').replace(/\n?```\s*$/, '');
          pre.appendChild(code);
          content.appendChild(pre);
        }
      }
      continue;
    }
    if (!block.text.trim()) continue;
    if (listTag) {
      if (!list || list.tagName.toLowerCase() !== listTag) {
        list = doc.createElement(listTag);
        content.appendChild(list);
      }
      const li = doc.createElement('li');
      appendDraftText(doc, li, block, entityOf);
      list.appendChild(li);
      continue;
    }
    if (block.type === 'code-block') {
      const pre = doc.createElement('pre');
      const code = doc.createElement('code');
      code.textContent = block.text;
      pre.appendChild(code);
      content.appendChild(pre);
      continue;
    }
    const p = doc.createElement('p');
    appendDraftText(doc, p, block, entityOf);
    if (block.type === 'blockquote') {
      const quote = doc.createElement('blockquote');
      quote.appendChild(p);
      content.appendChild(quote);
    } else if (block.type === 'header-one' || block.type === 'header-two') {
      // The article's title is the item's title, so its headings start one level lower
      const heading = doc.createElement(block.type === 'header-one' ? 'h2' : 'h3');
      while (p.firstChild) heading.appendChild(p.firstChild);
      content.appendChild(heading);
    } else {
      content.appendChild(p);
    }
  }

  if (!(content.textContent || '').trim() && !content.querySelector('img')) return null;
  Array.from(content.children).forEach(child => content.insertBefore(doc.createTextNode('\n\n'), child));
  const created = article.created_at && !Number.isNaN(Date.parse(article.created_at))
    ? new Date(article.created_at).toISOString()
    : status.created_timestamp ? new Date(status.created_timestamp * 1000).toISOString() : undefined;
  return {
    content,
    title: (article.title || '').replace(/\s+/g, ' ').trim() || undefined,
    author: status.author?.name || undefined,
    publishedDate: created,
    leadImage: cover || undefined,
  };
}

/**
 * A Draft.js block's text with its bold, italic and struck-through parts and its links. A line
 * break inside the block becomes a <br>.
 */
function appendDraftText(doc: Document, parent: HTMLElement, block: DraftBlock, entityOf: (key: number | string) => DraftEntity | undefined): void {
  const chars = Array.from(block.text);
  const styles: string[][] = chars.map(() => []);
  const links: string[] = chars.map(() => '');
  for (const r of block.inlineStyleRanges || []) {
    for (let i = r.offset; i < r.offset + r.length && i < chars.length; i++) {
      if (['Bold', 'Italic', 'Strikethrough'].includes(r.style) && !styles[i].includes(r.style)) styles[i].push(r.style);
    }
  }
  for (const r of block.entityRanges || []) {
    const entity = entityOf(r.key);
    const url = entity?.type === 'LINK' ? entity.data?.url || '' : '';
    if (!/^https?:\/\//i.test(url)) continue;
    for (let i = r.offset; i < r.offset + r.length && i < chars.length; i++) links[i] = url;
  }
  const sameRun = (i: number, j: number) => links[i] === links[j] && styles[i].slice().sort().join() === styles[j].slice().sort().join();
  for (let i = 0; i < chars.length;) {
    let j = i + 1;
    while (j < chars.length && sameRun(i, j)) j++;
    let node: Node = doc.createDocumentFragment();
    chars.slice(i, j).join('').split('\n').forEach((part, n) => {
      if (n > 0) node.appendChild(doc.createElement('br'));
      if (part) node.appendChild(doc.createTextNode(part));
    });
    for (const style of ['Strikethrough', 'Italic', 'Bold']) {
      if (!styles[i].includes(style)) continue;
      const wrap = doc.createElement(style === 'Bold' ? 'strong' : style === 'Italic' ? 'em' : 's');
      wrap.appendChild(node);
      node = wrap;
    }
    if (links[i]) {
      const a = doc.createElement('a');
      a.setAttribute('href', links[i]);
      a.appendChild(node);
      node = a;
    }
    parent.appendChild(node);
    i = j;
  }
}
