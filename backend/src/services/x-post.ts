/**
 * An X post page, read into the shape of an article: an author row (profile picture, name,
 * handle), the text in its paragraphs, the photos, the quoted post as a tweet card, and a line
 * with the time and views. The Content tab, the read-along, the narration and Copy content
 * then treat the post like any article. Before this, Wallacast stored X's own page markup:
 * boxes inside boxes with the text in one <div>, so the read-along found no paragraph in it.
 *
 * X answers a plain fetch with the post page already built (seen 2026-12-08). The post shown
 * large is the one in the address: its text box has the class "text-lead", replies below it
 * have "text-body". A quoted post sits inside the post's own <article>, with a link to its
 * own status. The look follows the vault's "Tweet to admonition" command, without its
 * admonition: the app's own styles draw it (`.x-post` in App.css).
 *
 * An X Article (a long post with its own title) is left to the normal reader: it already has
 * real paragraphs and headings. Returns null for any page this cannot read, so the normal
 * reader takes it.
 */

export interface XPost {
  content: HTMLElement;
  /** The first words of the post (see xPostTitle) */
  title?: string;
  author?: string;
  publishedDate?: string;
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

  const content = doc.createElement('div');
  content.className = 'x-post';

  // Author row: profile picture, name, handle
  const name = nameIn(main, handle);
  const avatarImg = Array.from(main.querySelectorAll('img[src*="profile_images"]'))
    .find(img => !(quote && quote.contains(img)) && (img.getAttribute('alt') || '').toLowerCase() === `@${handle.toLowerCase()}`)
    || Array.from(main.querySelectorAll('img[src*="profile_images"]')).find(img => !(quote && quote.contains(img)));
  const authorRow = doc.createElement('p');
  authorRow.className = 'x-post-author';
  const avatarSrc = avatarImg?.getAttribute('src') || '';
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
  if (textBox) paragraphsOf(doc, textBox).forEach(p => content.appendChild(p));
  for (const src of mediaIn(main, quote)) {
    const figure = doc.createElement('figure');
    figure.className = 'x-post-media';
    const img = doc.createElement('img');
    img.setAttribute('src', src);
    img.setAttribute('alt', /video_thumb/.test(src) ? 'Video still' : '');
    figure.appendChild(img);
    content.appendChild(figure);
  }

  // The quoted post, as the tweet card the reader and the narration already know
  if (quote && otherBox) {
    const [qHandle, qId] = quoteStatus.split('/');
    const qLink = Array.from(quote.querySelectorAll('a')).find(a => statusOf(a) === quoteStatus && (a.textContent || '').trim());
    const card = doc.createElement('blockquote');
    card.className = 'twitter-tweet';
    const author = doc.createElement('p');
    author.className = 'tweet-author';
    const qName = nameIn(quote, qHandle);
    const qHandleShown = Array.from(quote.querySelectorAll('a')).map(a => (a.textContent || '').trim()).find(t => t.toLowerCase() === `@${qHandle}`) || `@${qHandle}`;
    if (qName) {
      const strong = doc.createElement('strong');
      strong.textContent = qName;
      author.appendChild(strong);
      author.appendChild(doc.createTextNode(' '));
    }
    const span = doc.createElement('span');
    span.className = 'tweet-handle';
    span.textContent = qHandleShown;
    author.appendChild(span);
    card.appendChild(author);
    paragraphsOf(doc, otherBox).forEach(p => card.appendChild(p));
    for (const src of mediaIn(quote, null)) {
      const img = doc.createElement('img');
      img.className = 'tweet-photo';
      img.setAttribute('src', src);
      img.setAttribute('alt', '');
      card.appendChild(img);
    }
    const footer = doc.createElement('p');
    footer.className = 'tweet-footer';
    const a = doc.createElement('a');
    a.setAttribute('href', `https://x.com/${qHandleShown.slice(1)}/status/${qId}`);
    a.textContent = (qLink?.textContent || '').trim() || 'View on X';
    footer.appendChild(a);
    card.appendChild(footer);
    content.appendChild(card);
  }

  // Time and views, the time linking to the post
  const stampText = Array.from(main.querySelectorAll('a'))
    .filter(a => !(quote && quote.contains(a)) && statusOf(a) === self)
    .map(a => (a.textContent || '').match(RE_STAMP)?.[0] || '')
    .find(Boolean) || '';
  const viewsText = Array.from(main.querySelectorAll('a'))
    .filter(a => !(quote && quote.contains(a)) && statusOf(a) === self)
    .map(a => (a.textContent || '').replace(/\s+/g, '').match(/^([\d.,]+[KMB]?)Views?$/i)?.[1] || '')
    .find(Boolean) || '';
  if (stampText || viewsText) {
    const meta = doc.createElement('p');
    meta.className = 'x-post-meta';
    const time = doc.createElement('a');
    time.setAttribute('href', statusUrl);
    time.textContent = stampText || 'View on X';
    meta.appendChild(time);
    if (viewsText) meta.appendChild(doc.createTextNode(` · ${viewsText} views`));
    content.appendChild(meta);
  }

  // Nothing read: the normal reader takes the page
  if (!textBox && !content.querySelector('figure, blockquote')) return null;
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
  return { content, title: xPostTitle(words) || undefined, author: name || undefined, publishedDate: isoFromStamp(stampText) };
}
