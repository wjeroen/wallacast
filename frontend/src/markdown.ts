// Shared HTML <-> Markdown conversion for the article/text editor and "Copy content".
//
// Both directions are built on battle-tested libraries (turndown for HTML->Markdown,
// marked for Markdown->HTML) so the boring 95% (escaping, nested lists, inline
// formatting, GFM tables, images) is handled correctly. On top of that we add a few
// custom rules so Wallacast's special structures round-trip losslessly AND stay
// human-readable in Obsidian:
//
//   - LessWrong/EA Forum LLM blocks (<div class="llm-content-block" data-model-name="X">)
//     <-> Obsidian callout `> [!ai] X`
//   - Tweet embeds (<blockquote class="twitter-tweet">) <-> `> [!tweet]` callout
//   - Highlights (<mark>) <-> Obsidian's `==text==`
//   - Tables -> GFM pipe tables, images -> ![alt](url) (standard, Obsidian-native)
//   - Footnotes (LessWrong/EA Forum `#fnXXX`, Substack `#footnote-N`) <-> Markdown
//     `[^n]` references and `[^n]: ...` definitions (renumbered 1..N, back-links dropped)
//   - Anything else we don't recognize (iframes, figures with captions/width) is KEPT as
//     raw HTML so no information is silently dropped, and Obsidian renders raw HTML too.
//
// Because the SAME functions power both the editor and "Copy content", what you copy is
// exactly what you'd see in the editor.

import TurndownService from 'turndown';
import { gfm } from 'turndown-plugin-gfm';
import { marked, type TokenizerAndRendererExtension } from 'marked';
// The `.js` extensions on these relative imports are for the backend, which runs a
// byte-identical copy of this file under Node (see the HTML parser note below). Node's
// module loader needs the extension, Vite and TypeScript resolve it to the `.ts` file.
import type { ContentItem, Comment } from './types.js';
import { cleanHtml, formatDuration, sourceUrls } from './format.js';
import { obsidianTag, typeTagFor } from './tags.js';
import { cleanRanges, rangeIndexAt, type MarkRange } from './highlights.js';

// The HTML parser behind every conversion. In the browser this is the built-in DOMParser.
// The backend serves "Copy content" over the API by running this very file, copied byte
// for byte into backend/src/shared/ (backend/scripts/test-markdown-export.mts fails when
// the copy drifts). Node has no DOM, so the backend installs jsdom's DOMParser through
// setHtmlParser() before the first conversion. Nothing else differs between the two.
export interface HtmlParser {
  parseFromString(html: string, type: 'text/html'): Document;
}
let htmlParser: HtmlParser | null = null;
export function setHtmlParser(parser: HtmlParser): void {
  htmlParser = parser;
}
function parseHtml(html: string): Document {
  if (!htmlParser) htmlParser = new DOMParser();
  return htmlParser.parseFromString(html, 'text/html');
}

// Prefix every line of a block with the Markdown blockquote marker `> ` (used for callouts).
function quoteLines(text: string): string {
  return text.split('\n').map((l) => (l ? '> ' + l : '>')).join('\n');
}

function buildTurndown(): TurndownService {
  const td = new TurndownService({
    headingStyle: 'atx', // # Heading (not underline style)
    codeBlockStyle: 'fenced', // ```code``` (not indented)
    bulletListMarker: '-',
    emDelimiter: '*',
    hr: '---',
  });

  // GFM: tables, strikethrough, task lists.
  td.use(gfm);

  // LLM content block -> Obsidian callout. The callout title is the model name verbatim,
  // so it round-trips back into data-model-name exactly.
  td.addRule('llmContentBlock', {
    filter: (node) =>
      node.nodeName === 'DIV' &&
      typeof (node as HTMLElement).className === 'string' &&
      (node as HTMLElement).classList.contains('llm-content-block'),
    replacement: (content, node) => {
      const model = ((node as HTMLElement).getAttribute('data-model-name') || '').trim();
      const header = `[!ai]${model ? ' ' + model : ''}`;
      const body = content.trim();
      return '\n\n' + quoteLines([header, '', body].join('\n')) + '\n\n';
    },
  });

  // Tweet embed -> [!tweet] callout. `content` already holds the tweet text plus the
  // status link converted to Markdown, so the URL is preserved.
  td.addRule('tweetEmbed', {
    filter: (node) =>
      node.nodeName === 'BLOCKQUOTE' &&
      typeof (node as HTMLElement).className === 'string' &&
      (node as HTMLElement).classList.contains('twitter-tweet'),
    replacement: (content) => {
      const body = content.trim();
      return '\n\n' + quoteLines(['[!tweet]', '', body].join('\n')) + '\n\n';
    },
  });

  // Fenced code blocks sized to their content: turndown's built-in rule always uses three
  // backticks, so a code block CONTAINING ``` would end its own fence early. Reuses the
  // fence-sizing helper the summary blocks use.
  td.addRule('fencedCodeSafeFence', {
    filter: (node, options) =>
      options.codeBlockStyle === 'fenced' &&
      node.nodeName === 'PRE' &&
      node.firstChild !== null &&
      node.firstChild.nodeName === 'CODE',
    replacement: (_content, node) => {
      const code = (node as HTMLElement).firstChild as HTMLElement;
      const cls = code.getAttribute('class') || '';
      const lang = (cls.match(/language-(\S+)/) || [null, ''])[1] || '';
      return '\n\n' + fencedBlock(lang, code.textContent || '') + '\n\n';
    },
  });

  // Anchors are inline in Markdown, but Substack and Instagram wrap a whole embed card in
  // one. Turndown's built-in link rule would then put [ ... ](url) around block content, and
  // a Markdown link cannot span a blank line, so the note shows a literal "[" on its own line
  // and a "](url)" line further down. The HTML parser makes it stranger still: an <a> around
  // a <blockquote> is reconstructed INSIDE the blockquote (the adoption agency algorithm), so
  // those brackets land inside the tweet callout, and an empty leftover <a> stays behind.
  //
  // So an anchor holding block content emits its content instead, with the address on its own
  // line after it, unless that address is already linked in the same card (a tweet's footer
  // links its own status, so repeating it would be noise). An anchor whose content converted
  // to nothing, typically an avatar image that had no usable src, emits nothing at all rather
  // than a stray "[](url)".
  td.addRule('anchor', {
    filter: (node) => node.nodeName === 'A' && !!(node as HTMLElement).getAttribute('href'),
    replacement: (content, node) => {
      const el = node as HTMLElement;
      const body = content.trim();
      if (!body) return '';
      const rawHref = el.getAttribute('href') || '';
      // The ordinary case: a link whose content is a phrase, or a single image.
      if (!/\n/.test(body) && !el.querySelector(BLOCK_LEVEL_SELECTOR)) {
        const rawTitle = (el.getAttribute('title') || '').replace(/(\n+\s*)+/g, '\n');
        const title = rawTitle ? ` "${rawTitle.replace(/"/g, '\\"')}"` : '';
        return `[${body}](${rawHref}${title})`;
      }
      const scope = el.closest('blockquote, figure, li, section, article, aside, table, div') || el.parentElement;
      const linkedNearby = !!scope && Array.from(scope.querySelectorAll('a[href]'))
        .some((other) => other !== el && other.getAttribute('href') === rawHref);
      const address = body.includes(rawHref) || linkedNearby ? '' : `\n\n${rawHref}`;
      return `\n\n${body}${address}\n\n`;
    },
  });

  // Keep structures with no clean Markdown equivalent as raw HTML islands (no data loss).
  td.keep(['iframe', 'sup', 'sub', 'kbd', 'video', 'audio']);

  // Keep figures as raw HTML islands when they carry a caption or an explicit width. Both
  // are things Markdown can't faithfully express (a `<figcaption>`, or a percentage width on
  // the `<figure>`, e.g. LessWrong's `image_resized` / `style="width:20.8%"`). A bare
  // `<figure><img></figure>` with neither still converts to a plain Markdown image.
  td.keep((node) => {
    const el = node as HTMLElement;
    if (el.nodeName !== 'FIGURE') return false;
    const hasWidth =
      /width\s*:/i.test(el.getAttribute('style') || '') ||
      (el.getAttribute('class') || '').includes('image_resized');
    const hasCaption = !!el.querySelector('figcaption');
    return hasWidth || hasCaption;
  });

  // Images: emit Obsidian's `![alt|WIDTH](src)` when a bare image has an explicit pixel
  // width, so it keeps its size through the round-trip (standard Markdown can't carry width).
  td.addRule('imageWithWidth', {
    filter: 'img',
    replacement: (_content, node) => {
      const el = node as HTMLElement;
      const src = el.getAttribute('src') || '';
      if (!src) return '';
      const alt = (el.getAttribute('alt') || '').replace(/\n/g, ' ');
      const width = imageWidth(el);
      const label = width ? `${alt}|${width}` : alt;
      return `![${label}](${src})`;
    },
  });

  // Highlights (<mark>, see highlights.ts) -> Obsidian's ==text==, per line, with the spaces
  // at the edges outside the markers: Obsidian shows neither `==text ==` nor a highlight
  // across a line break.
  td.addRule('highlight', {
    filter: 'mark',
    replacement: (content) =>
      content
        .split('\n')
        .map((line) => {
          const m = line.match(/^(\s*)([\s\S]*?)(\s*)$/);
          return m && m[2] ? `${m[1]}==${m[2]}==${m[3]}` : line;
        })
        .join('\n'),
  });

  return td;
}

// ==text== (Obsidian's highlight) -> <mark>text</mark>, the reverse of the turndown rule above
const highlightExtension: TokenizerAndRendererExtension = {
  name: 'highlight',
  level: 'inline',
  start(src: string) {
    const i = src.indexOf('==');
    return i < 0 ? undefined : i;
  },
  tokenizer(src: string) {
    const m = /^==(?=\S)([\s\S]*?\S)==(?!=)/.exec(src);
    if (!m) return undefined;
    return { type: 'highlight', raw: m[0], text: m[1], tokens: this.lexer.inlineTokens(m[1]) };
  },
  renderer(token) {
    return `<mark>${this.parser.parseInline(token.tokens || [])}</mark>`;
  },
};
marked.use({ extensions: [highlightExtension] });

// The elements that start a new block, so an anchor wrapping one cannot stay an inline link.
const BLOCK_LEVEL_SELECTOR =
  'address, article, aside, blockquote, details, div, dl, fieldset, figcaption, figure, ' +
  'footer, form, h1, h2, h3, h4, h5, h6, header, hr, li, main, nav, ol, p, pre, section, ' +
  'table, ul';

// Read an integer pixel width from an <img>'s width attribute or inline style. Returns null
// when there's no explicit width (or it's a percentage).
function imageWidth(el: HTMLElement): number | null {
  const attr = el.getAttribute('width');
  if (attr && /^\d+$/.test(attr.trim())) return parseInt(attr.trim(), 10);
  const style = el.getAttribute('style') || '';
  const m = style.match(/(?:^|;)\s*width\s*:\s*(\d+)px/i);
  if (m) return parseInt(m[1], 10);
  return null;
}

const turndownService = buildTurndown();

// How big a <figure> may be (in characters of markup) before the export refuses to keep it
// as a raw HTML island. The keep-figures rule exists for small captioned or width-styled
// images; page widgets (alignment.anthropic.com builds whole interactive diagrams inside
// <figure>) blew one note up to 78% raw HTML with single lines of 78k characters that
// scroll sideways in Obsidian.
const RAW_FIGURE_MAX_CHARS = 1500;

// Prepare the parsed document for turndown. MUTATES `doc`, like extractFootnotes does.
// Returns the collected TeX strings; the caller swaps their tokens in AFTER conversion,
// because turndown escapes backslashes and underscores in text it converts, which would
// corrupt the TeX.
// - <math> carrying its original TeX (arXiv's HTML keeps it in an annotation element)
//   becomes $...$/$$...$$, which Obsidian renders natively.
// - LaTeX equation tables (pure layout scaffolding around display math) unwrap to a
//   paragraph, because Obsidian does not render $$ inside a raw HTML island.
// - A bare <pre> without a <code> child is wrapped in one, so it becomes a real fenced
//   code block instead of loose text whose indented lines read as accidental code blocks.
// - A <figure> bigger than RAW_FIGURE_MAX_CHARS is reduced to its images, its data tables
//   (inline sizing styles dropped), and its caption; when nothing displayable survives, a
//   short note marks the omission.
function preprocessForExport(doc: Document): string[] {
  // What the Content tab never shows: scripts and stylesheets (their code would come out as
  // text), the text a page has for browsers without scripts ("This website requires
  // javascript"), and inert <template> content. The sanitizer drops the first three and a
  // browser never renders the last, so Copy content and the editor leave them out too and
  // every view holds the same text (backend/scripts/test-views-match.mts).
  doc.querySelectorAll('script, style, noscript, template').forEach((el) => el.remove());

  const mathTexts: string[] = [];
  doc.querySelectorAll('math').forEach((math) => {
    const tex = math.querySelector('annotation[encoding="application/x-tex"]')?.textContent?.trim();
    if (!tex) return;
    const block = math.getAttribute('display') === 'block';
    mathTexts.push(block ? `$$${tex}$$` : `$${tex}$`);
    math.replaceWith(doc.createTextNode(`XWCMATHX${mathTexts.length - 1}X`));
  });

  doc.querySelectorAll('table.ltx_equation, table.ltx_equationgroup').forEach((table) => {
    const text = (table.textContent || '').replace(/\s+/g, ' ').trim();
    if (!text) {
      table.remove();
      return;
    }
    const p = doc.createElement('p');
    p.textContent = text;
    table.replaceWith(p);
  });

  // Some sites keep the whole footnote inside the sentence instead of linking to one at the
  // end of the article, and lean on their own stylesheet to hide it until asked:
  //   - Distill-style (alignment.anthropic.com): <d-footnote>the note</d-footnote>
  //   - Tufte-style sidenotes (collusion.wiki): an empty <label class="margin-toggle
  //     sidenote-number"> whose number is drawn by CSS, a hidden <input class="margin-toggle">
  //     that reveals it on a phone, then <span class="sidenote">the note</span>
  // Neither tag means anything to turndown, so it unwraps them and the note reads as part of
  // the sentence it interrupts, with no marker at all. Rewrite each into the
  // marker-plus-definition-list shape extractFootnotes already understands, which then
  // renumbers them 1..N. (Articles fetched after this landed already arrive with a real
  // footnotes section, see normalizeSidenotes in the backend's article-fetcher; this repairs
  // the ones stored before that, with no refetch.)
  const inlineFootnotes = Array.from(doc.querySelectorAll('d-footnote, span.sidenote, span.marginnote'));
  if (inlineFootnotes.length > 0) {
    const list = doc.createElement('ol');
    list.className = 'footnotes';
    inlineFootnotes.forEach((note, i) => {
      const id = `fn-inline-${i + 1}`;
      const body = note.innerHTML;
      // A Tufte note hangs off a toggle pair sitting just before it, both carrying no text.
      let prev = note.previousElementSibling;
      while (
        prev &&
        (prev.nodeName === 'INPUT' || prev.nodeName === 'LABEL') &&
        (prev.getAttribute('class') || '').includes('margin-toggle')
      ) {
        const before = prev.previousElementSibling;
        prev.remove();
        prev = before;
      }
      const sup = doc.createElement('sup');
      const link = doc.createElement('a');
      link.setAttribute('href', `#${id}`);
      link.textContent = `[${i + 1}]`;
      sup.appendChild(link);
      note.replaceWith(sup);
      const li = doc.createElement('li');
      li.id = id;
      li.innerHTML = body;
      list.appendChild(li);
    });
    doc.body.appendChild(list);
  }

  doc.querySelectorAll('pre').forEach((pre) => {
    if (pre.querySelector('code')) return;
    const code = doc.createElement('code');
    while (pre.firstChild) code.appendChild(pre.firstChild);
    pre.appendChild(code);
  });

  doc.querySelectorAll('figure').forEach((fig) => {
    if (fig.outerHTML.length <= RAW_FIGURE_MAX_CHARS) return;
    const parts: Element[] = [];
    for (const img of Array.from(fig.querySelectorAll('img'))) {
      const p = doc.createElement('p');
      p.appendChild(img);
      parts.push(p);
    }
    // Top-level tables only: appending a nested table would rip it out of its parent.
    for (const table of Array.from(fig.querySelectorAll('table'))) {
      if (table.parentElement?.closest('table')) continue;
      table.querySelectorAll('[style]').forEach((el) => el.removeAttribute('style'));
      table.removeAttribute('style');
      parts.push(table);
    }
    const capText = fig.querySelector('figcaption')?.textContent?.replace(/\s+/g, ' ').trim();
    if (parts.length === 0) {
      const p = doc.createElement('p');
      const em = doc.createElement('em');
      em.textContent = '[Interactive figure omitted, see the original page]';
      p.appendChild(em);
      parts.push(p);
    }
    if (capText) {
      const p = doc.createElement('p');
      const em = doc.createElement('em');
      em.textContent = capText;
      p.appendChild(em);
      parts.push(p);
    }
    const wrap = doc.createElement('div');
    parts.forEach((el) => wrap.appendChild(el));
    fig.replaceWith(wrap);
  });

  return mathTexts;
}

/**
 * Convert article/comment HTML into readable Markdown (Obsidian-friendly).
 * Preserves headings, lists, blockquotes, bold/italic, links, images, tables, code,
 * math (as $TeX$), and Wallacast's LLM blocks / tweet embeds (as callouts).
 */
export function htmlToMarkdown(html: string): string {
  if (!html) return '';
  const doc = parseHtml(html);
  const mathTexts = preprocessForExport(doc);
  const footnotes = extractFootnotes(doc);
  let md = turndownService.turndown(doc.body.innerHTML).trim();
  if (footnotes.length > 0) {
    md = md.trim() + '\n\n' + footnotes
      .map((f) => {
        // Every line after the first gets the standard 4-space indent so it stays part
        // of the footnote (blank separator lines stay blank).
        const [first, ...rest] = f.body.split('\n');
        const cont = rest.map((l) => (l.trim() ? '    ' + l : '')).join('\n');
        return `[^${f.n}]: ${first}` + (rest.length > 0 ? '\n' + cont : '');
      })
      .join('\n\n');
  }
  // Turn the inline marker tokens left by extractFootnotes into `[^n]`, also those inside a
  // note that points at another note.
  md = md.replace(/XWCFNREFX(\d+)X/g, (_m, n) => `[^${n}]`);
  // Swap the math tokens for their TeX only now, AFTER every turndown pass (the body above
  // and the footnote bodies inside extractFootnotes), so no pass can escape the TeX.
  md = md.replace(/XWCMATHX(\d+)X/g, (_m, i) => mathTexts[Number(i)] ?? '');
  return md.trim();
}

// The links of a footnote. The number in the text points at the note: #fn1, #fn:1, #fn-side-1
// (most sites), #footnote-1 (Substack, Anthropic), #citation-bottom-1 and #user-content-fn-1
// (OpenAI), #note-1 (alignment.openai.com). The note links back to the text: #fnref1,
// #footnote-anchor-1, #footnote-ref-1, #citation-top-1, #note-ref-1.
const NOTE_LINK = /^#(user-content-)?(fn(?!ref)|footnote-(?!anchor|ref)|citation-bottom-|note-(?!ref))/i;
const BACK_LINK = /^#(user-content-)?(fnref|footnote-(anchor|ref)|citation-top-|note-ref)/i;

/** What a footnote's number in the text says, without brackets: "1", "*". Empty when it is no such mark. */
export function footnoteLabel(text: string | null): string {
  const label = (text || '').replace(/[\s[\]()]/g, '');
  return /^(\d{1,3}|[a-z]{1,2}|[*†‡§¶]{1,3})$/i.test(label) ? label : '';
}

/** A number in the text that points at a note. The two rarer addresses could also be a plain
 *  link to a part of the page, so those need a number as their text. */
export function isNoteLink(a: Element): boolean {
  const href = a.getAttribute('href') || '';
  return NOTE_LINK.test(href) && (/^#(fn|footnote-)/i.test(href) || footnoteLabel(a.textContent) !== '');
}

/** The id of a note, as its links name it */
export function isNoteId(id: string): boolean {
  return NOTE_LINK.test('#' + id);
}

/** The link in a note that goes back to the text */
export function isNoteBackLink(a: Element): boolean {
  return BACK_LINK.test(a.getAttribute('href') || '');
}

/** The number some sites print in front of a note themselves, in a <span> of its own:
 *  <span>01</span>The note (Anthropic), <span>1</span><div>The note</div> (OpenAI) */
export function printedNoteNumber(note: Element, label: string): Element | null {
  const first = note.firstElementChild;
  if (!first || first.tagName !== 'SPAN' || !/^\d+$/.test(label)) return null;
  const before = first.previousSibling?.textContent || '';
  const text = (first.textContent || '').trim();
  return !before.trim() && /^\d+$/.test(text) && Number(text) === Number(label) ? first : null;
}

interface ExtractedFootnote {
  n: number;
  body: string;
}

// Convert article footnotes into Markdown footnote syntax. Handles LessWrong/EA Forum
// (`<sup><a href="#fnXXX">[1]</a></sup>` + an `<ol>` of definitions with `^` back-links) and
// Substack (`<a href="#footnote-1">1</a>` + `#footnote-anchor-1` back-links). MUTATES `doc`:
// each inline marker becomes a token (the caller swaps it for `[^n]`), and the definition
// elements are removed and returned so the caller can append `[^n]: ...` lines. References are
// renumbered 1..N by first appearance; back-reference carets are dropped.
function extractFootnotes(doc: Document): ExtractedFootnote[] {
  const markers = Array.from(doc.querySelectorAll('a[href^="#"]')).filter(isNoteLink);
  if (markers.length === 0) return [];

  const targetToNum = new Map<string, number>();
  const order: Array<{ id: string; n: number; label: string }> = [];
  let counter = 0;

  for (const a of markers) {
    const id = decodeURIComponent((a.getAttribute('href') || '').slice(1));
    if (!id) continue;
    if (!targetToNum.has(id)) {
      targetToNum.set(id, ++counter);
      order.push({ id, n: counter, label: footnoteLabel(a.textContent) });
    }
    const n = targetToNum.get(id)!;
    // Replace the whole <sup> wrapper if it only holds this marker, else just the <a>.
    const sup = a.closest('sup');
    const toReplace = sup && (sup.textContent || '').trim() === (a.textContent || '').trim() ? sup : a;
    toReplace.parentNode?.replaceChild(doc.createTextNode(`XWCFNREFX${n}X`), toReplace);
  }

  const footnotes: ExtractedFootnote[] = [];
  const parents = new Set<Element>();

  for (const { id, n, label } of order) {
    let def = doc.getElementById(id);
    if (!def) continue;
    // Substack hangs the id on the little number link, not on the note itself:
    //   <div class="footnote"><a id="footnote-1" href="#footnote-anchor-1">1</a>
    //     <div class="footnote-content">…the actual note…</div></div>
    // so the element the id names holds nothing but the digit, and the note would be left
    // behind in the body as a loose paragraph. Step up to the block that holds it. Only an
    // anchor that links BACK to the marker is treated this way, which is what makes this
    // safe: LessWrong/EA Forum put the id on the <li> that holds the text, and the section
    // markdownToHtml rebuilds puts it on the <li> too, so neither of those moves.
    if (
      def.tagName === 'A' &&
      /^#(footnote-anchor|fnref)/i.test(def.getAttribute('href') || '') &&
      def.parentElement &&
      def.parentElement.tagName !== 'BODY'
    ) {
      def = def.parentElement;
    }
    // Drop back-reference links (and their <sup> wrappers), and the number the site printed itself.
    printedNoteNumber(def, label)?.remove();
    Array.from(def.querySelectorAll('a[href^="#"]')).filter(isNoteBackLink).forEach((back) => {
      const sup = back.closest('sup');
      (sup && (sup.textContent || '').trim() === (back.textContent || '').trim() ? sup : back).remove();
    });
    // Keep the block structure (multi-paragraph footnotes are real); just tame extra blanks.
    // The old `\s+ -> ' '` collapse flattened every footnote to one line, which destroyed
    // multi-paragraph footnotes on each edit round-trip.
    let body = turndownService.turndown(def.innerHTML).trim();
    body = body.replace(/^[\^↩\s]+/, '').replace(/[↩\s]+$/, '').replace(/\n{3,}/g, '\n\n').trim();
    footnotes.push({ n, body });
    if (def.parentElement) parents.add(def.parentElement);
    def.remove();
  }

  // Remove now-empty footnote containers (the <ol>, and a wrapping footnotes section).
  parents.forEach((p) => {
    if (p.childElementCount === 0) {
      const gp = p.parentElement;
      p.remove();
      // The canonical section is `<section class="footnotes"><hr><ol>…</ol></section>`.
      // With the <ol> gone, a leftover lone <hr> would round-trip into a stray `---`
      // at the end of the body (and accumulate one more per edit), so treat a section
      // whose only remains are <hr>s as empty.
      if (gp && /footnote/i.test(gp.className || '')) {
        const meaningful = Array.from(gp.children).filter((c) => c.tagName !== 'HR');
        if (meaningful.length === 0) gp.remove();
      }
    }
  });

  return footnotes.sort((a, b) => a.n - b.n);
}

/**
 * Convert Markdown back into the cleaned HTML we store in `html_content`.
 * Reconstructs `[!ai]` / `[!tweet]` callouts into the structures the player renders,
 * and strips <script>/<style> as a safety guard (the backend strips again on save).
 */
export function markdownToHtml(markdown: string): string {
  if (!markdown) return '';

  let md = markdown;

  // Footnotes: pull out the `[^k]: body` definitions, then turn inline `[^k]` references into
  // <sup> links. Rendered back as one canonical, clickable footnote section at the end (ids
  // `fn-k` / `fnref-k`: recognized by the player's footnote click handler).
  //
  // A definition is NOT just its first line: standard Markdown continues a footnote with
  // 4-space (or tab) indented blocks, plus lazy unindented lines directly under the marker.
  // Leaving those behind made marked render them as indented CODE BLOCKS stranded above
  // the footnotes section, so we walk lines and consume the whole definition.
  const footnoteDefs = new Map<string, string>();
  {
    const lines = md.split('\n');
    const kept: string[] = [];
    let i = 0;
    while (i < lines.length) {
      const def = lines[i].match(/^[ \t]*\[\^([^\]]+)\]:[ \t]?(.*)$/);
      if (!def) {
        kept.push(lines[i]);
        i++;
        continue;
      }
      const bodyLines: string[] = [(def[2] || '').trim()];
      i++;
      // Lazy continuation: unindented non-blank lines right below the marker still belong
      // to the first paragraph (standard Markdown), until a blank line or a new definition.
      while (
        i < lines.length &&
        lines[i].trim() !== '' &&
        !/^[ \t]*\[\^[^\]]+\]:/.test(lines[i]) &&
        !/^(?: {4}|\t)/.test(lines[i])
      ) {
        bodyLines.push(lines[i].trim());
        i++;
      }
      // Indented continuation: 4-space/tab blocks belong to this footnote; blank lines
      // between them are kept as paragraph breaks (but only when more continuation follows).
      while (i < lines.length) {
        if (/^(?: {4}|\t)/.test(lines[i])) {
          bodyLines.push(lines[i].replace(/^(?: {4}|\t)/, ''));
          i++;
        } else if (lines[i].trim() === '') {
          let j = i + 1;
          while (j < lines.length && lines[j].trim() === '') j++;
          if (j < lines.length && /^(?: {4}|\t)/.test(lines[j])) {
            bodyLines.push('');
            i = j;
          } else {
            break;
          }
        } else {
          break;
        }
      }
      footnoteDefs.set(String(def[1]).trim(), bodyLines.join('\n').trim());
    }
    md = kept.join('\n');
  }
  const linkNotes = (text: string) => text.replace(/\[\^([^\]]+)\]/g, (whole, key) => {
    const k = String(key).trim();
    if (!footnoteDefs.has(k)) return whole;
    return `<sup class="footnote-ref" id="fnref-${k}"><a href="#fn-${k}">[${k}]</a></sup>`;
  });
  if (footnoteDefs.size > 0) {
    md = linkNotes(md);
    // A note can point at another note
    footnoteDefs.forEach((body, key) => footnoteDefs.set(key, linkNotes(body)));
  }

  let rawHtml = marked.parse(md, { gfm: true, async: false }) as string;

  if (footnoteDefs.size > 0) {
    const items = Array.from(footnoteDefs.entries())
      .map(([key, body]) => {
        const backref = ` <a href="#fnref-${key}" class="footnote-backref" aria-label="Back to content">↩</a>`;
        // Multi-block bodies (paragraphs, rules, lists) need block parsing; the backref
        // tucks inside the last paragraph so it doesn't sit alone on its own line.
        if (/\n\s*\n/.test(body)) {
          const parsed = (marked.parse(body, { gfm: true, async: false }) as string).trim();
          const inner = /<\/p>$/.test(parsed) ? parsed.replace(/<\/p>$/, `${backref}</p>`) : parsed + backref;
          return `<li id="fn-${key}">${inner}</li>`;
        }
        return `<li id="fn-${key}">${marked.parseInline(body, { async: false }) as string}${backref}</li>`;
      })
      .join('');
    rawHtml += `<section class="footnotes"><hr><ol>${items}</ol></section>`;
  }

  const doc = parseHtml(rawHtml);

  // Obsidian image-resize syntax: marked renders `![alt|200](url)` with alt="alt|200".
  // Split the trailing `|width` back out into a width attribute so narrow images keep size.
  doc.querySelectorAll('img').forEach((img) => {
    const alt = img.getAttribute('alt') || '';
    const m = alt.match(/^(.*)\|(\d+)$/);
    if (m) {
      img.setAttribute('alt', m[1]);
      img.setAttribute('width', m[2]);
    }
  });

  // Turn callout blockquotes back into their original structures.
  doc.querySelectorAll('blockquote').forEach((bq) => {
    const firstP = bq.querySelector(':scope > p');
    if (!firstP) return;

    const text = (firstP.textContent || '').trim();
    // Only single-line marker paragraphs (our emitter always puts the marker on its own
    // line via a blank callout line). A merged multi-line first paragraph is left as a
    // normal blockquote rather than risk mis-parsing.
    if (/\n/.test(text)) return;

    const m = text.match(/^\[!(\w+)\]\+?\s*(.*)$/);
    if (!m) return;

    const type = m[1].toLowerCase();
    const title = (m[2] || '').trim();

    if (type === 'ai') {
      const div = doc.createElement('div');
      div.className = 'llm-content-block';
      if (title) div.setAttribute('data-model-name', title);
      // Move every child except the marker paragraph into the new div.
      Array.from(bq.childNodes).forEach((ch) => {
        if (ch !== firstP) div.appendChild(ch);
      });
      bq.replaceWith(div);
    } else if (type === 'tweet') {
      bq.className = 'twitter-tweet';
      firstP.remove(); // drop the [!tweet] marker line
    }
  });

  doc.querySelectorAll('script, style').forEach((el) => el.remove());

  return doc.body.innerHTML.trim();
}

// ---------------------------------------------------------------------------
// Markdown export with Obsidian properties (YAML frontmatter), and the reverse
// ---------------------------------------------------------------------------

function yamlStr(s: string): string {
  // A JSON string literal is a valid YAML double-quoted scalar, escapes included.
  return JSON.stringify(s.replace(/\s+/g, ' ').trim());
}

function isoDate(value?: string | null): string | null {
  if (!value) return null;
  const d = new Date(value);
  return isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}

/**
 * The Obsidian-properties block for an item. Only keys Obsidian understands natively get
 * special treatment (`tags` is a real tag list, ISO dates become Date properties); the rest
 * are plain text. The first tag is always the item's type tag (article / text / podcast / video).
 * `source` is the human URL (the EA Forum bot mirror is rewritten back), never a synthetic
 * `wallacast://` one. No internal ids: an import creates a NEW item, it never overwrites.
 */
export function buildFrontmatter(item: ContentItem, comments: Comment[]): string {
  const out: string[] = ['---'];
  out.push(`title: ${yamlStr(item.title || '')}`);
  if (item.author) out.push(`author: ${yamlStr(item.author)}`);
  if (item.type === 'podcast_episode' && item.podcast_show_name) {
    out.push(`show: ${yamlStr(item.podcast_show_name)}`);
  }
  // `source` is the article's own address; `alt-source` is a second address for the same
  // article, today the archive.is mirror Wallacast actually read, with the real URL promoted
  // to `source` (see sourceUrls in format.ts). An outside tool looking an item up by URL
  // matches on either, so a note resolves whichever of the two it happens to carry.
  const { source, altSource } = sourceUrls(item.url);
  if (source) out.push(`source: ${yamlStr(source)}`);
  if (altSource) out.push(`alt-source: ${yamlStr(altSource)}`);
  // A podcast's direct audio file (the RSS enclosure URL). The stored audio_url for
  // podcasts IS that public CDN link (the token decorator only touches our own
  // /api/content/ URLs), but guard on http(s) anyway so a local path can never leak.
  if (item.type === 'podcast_episode' && item.audio_url && /^https?:\/\//i.test(item.audio_url)) {
    out.push(`audio: ${yamlStr(item.audio_url)}`);
  }
  const published = isoDate(item.published_at);
  if (published) out.push(`published: ${published}`);
  const tags = [typeTagFor(item.type)];
  for (const t of item.tags || []) {
    const o = obsidianTag(t);
    if (o && !tags.includes(o)) tags.push(o);
  }
  out.push('tags:');
  for (const t of tags) out.push(`  - ${t}`);
  // A podcast's or video's description IS the body (see contentToMarkdown), so no property for it.
  const descriptionIsBody = item.type === 'podcast_episode' || item.type === 'video';
  if (!descriptionIsBody && item.description) {
    const d = cleanHtml(item.description).replace(/\s+/g, ' ').trim();
    if (d) out.push(`description: ${yamlStr(d)}`);
  }
  if (descriptionIsBody && item.duration) {
    out.push(`duration: ${yamlStr(formatDuration(item.duration))}`);
  }
  if (item.karma !== undefined && item.karma !== null) out.push(`upvotes: ${item.karma}`);
  const commentCount = item.comment_count || comments.length;
  if (commentCount > 0) out.push(`comments: ${commentCount}`);
  out.push('---');
  return out.join('\n');
}

export interface Frontmatter {
  meta: Record<string, string | string[]>;
  body: string; // the Markdown after the closing ---
}

function unquoteYaml(raw: string): string {
  const s = raw.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      return JSON.parse(s);
    } catch {
      return s.slice(1, -1);
    }
  }
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  return s;
}

/**
 * Read a leading YAML frontmatter block (the subset Obsidian writes: `key: value` scalars,
 * `key:` + `  - item` lists, inline `[a, b]` lists). Keys are lowercased. Returns null when
 * the text does not start with a `---` block, so callers can treat it as plain Markdown.
 */
export function parseFrontmatter(markdown: string): Frontmatter | null {
  const m = markdown.match(/^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
  if (!m) return null;
  const meta: Record<string, string | string[]> = {};
  let listKey: string | null = null;
  for (const line of m[1].split(/\r?\n/)) {
    const li = line.match(/^\s+-\s*(.*)$/);
    if (li && listKey) {
      (meta[listKey] as string[]).push(unquoteYaml(li[1]));
      continue;
    }
    const kv = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1].toLowerCase();
    const val = kv[2].trim();
    if (val === '') {
      meta[key] = [];
      listKey = key;
      continue;
    }
    listKey = null;
    if (val.startsWith('[') && val.endsWith(']')) {
      meta[key] = val.slice(1, -1).split(',').map((s) => unquoteYaml(s)).filter(Boolean);
      continue;
    }
    meta[key] = unquoteYaml(val);
  }
  return { meta, body: markdown.slice(m[0].length) };
}

/** Drop a first-line `# Title` that repeats the given title (an export puts one there). */
export function stripLeadingTitle(body: string, title: string): string {
  const m = body.match(/^\s*#\s+(.+?)\s*\r?\n/);
  if (!m) return body;
  if (m[1].trim().toLowerCase() !== (title || '').trim().toLowerCase()) return body;
  return body.slice(m[0].length).replace(/^\s*\n/, '');
}

/**
 * The comment summary text inside a fenced block's body, or null when the block is not one.
 *
 * The current export opens the block with `title: Comments summary`, which Obsidian's
 * callout plugins read as the callout's own title instead of showing it as a stray line of
 * body text. Exports made before 2026-09-01 opened it with a plain `Comments summary:`
 * line, so that spelling is still recognized.
 */
function stripCommentSummaryMarker(inner: string): string | null {
  const text = inner.trimStart();
  for (const marker of [COMMENT_SUMMARY_TITLE, COMMENT_SUMMARY_MARKER]) {
    if (text.slice(0, marker.length).toLowerCase() === marker.toLowerCase()) {
      return text.slice(marker.length).trim();
    }
  }
  return null;
}

/**
 * Pull the comment-summary fenced block out of a body and return the body without it.
 *
 * Only the part ABOVE the Comments heading is searched, which is exactly where an export
 * puts the block, so a fenced code block quoted inside a comment can never be mistaken for
 * one. A block is only taken when its first line is the marker, so ordinary code blocks in
 * the article are left alone.
 */
function extractCommentSummaryBlock(markdown: string): { body: string; comment_summary?: string } {
  const heading = markdown.match(COMMENTS_HEADING_RE);
  const limit = heading?.index ?? markdown.length;
  const head = markdown.slice(0, limit);
  const BLOCK_RE = /(^|\r?\n)[ \t]*(`{3,})[^\n]*\r?\n([\s\S]*?)\r?\n[ \t]*\2[ \t]*(?=\r?\n|$)/g;
  let m: RegExpExecArray | null;
  while ((m = BLOCK_RE.exec(head)) !== null) {
    const inner = stripCommentSummaryMarker(m[3]);
    if (inner === null) continue;
    const before = markdown.slice(0, m.index + m[1].length).replace(/\s+$/, '');
    const after = markdown.slice(m.index + m[0].length).replace(/^\s+/, '');
    return {
      body: [before, after].filter(Boolean).join('\n\n'),
      comment_summary: inner || undefined,
    };
  }
  return { body: markdown };
}

/**
 * The reverse of the summary blocks contentToMarkdown emits.
 *
 * The article summary is the fenced block the text STARTS with, right after the properties
 * block. The comment summary is a fenced block opening with `title: Comments summary`,
 * which an export places at the end of the body, directly above the Comments heading. Any
 * fence label is accepted (the user picks it in Settings), so callers should only use this
 * on text that had a properties block, which is what makes a leading code block unambiguous.
 *
 * Exports made before 2026-09-01 put the comment summary directly under the article summary
 * instead. That layout is still read, so older notes still round-trip.
 *
 * Returns the text with both blocks removed.
 */
export function splitExportedSummary(markdown: string): { body: string; summary?: string; comment_summary?: string } {
  const FENCE_RE = /^\s*(`{3,})[^\n]*\n([\s\S]*?)\n\1[ \t]*(?:\r?\n|$)/;
  let rest = markdown;
  const first = rest.match(FENCE_RE);
  if (!first) return { body: markdown };
  const summary = first[2].trim();
  if (!summary) return { body: markdown };
  rest = rest.slice(first[0].length).replace(/^\s*\n/, '');

  // Older layout: the comment summary is the very next block.
  const second = rest.match(FENCE_RE);
  if (second) {
    const marked = stripCommentSummaryMarker(second[2]);
    if (marked !== null) {
      return {
        body: rest.slice(second[0].length).replace(/^\s*\n/, ''),
        summary,
        comment_summary: marked || undefined,
      };
    }
  }

  const found = extractCommentSummaryBlock(rest);
  return { body: found.body, summary, comment_summary: found.comment_summary };
}

const COMMENT_HEADER_RE = /^\*\*(.+?)\*\*$/;
// One hash is what an export writes now, two is what it wrote before 2026-09-01.
const COMMENTS_HEADING_RE = /^#{1,2} Comments(?: \(\d+\))?[ \t]*$/m;

// Parse one exported comment header line ("**name • 12 points • 14/03/2026**").
function parseCommentHeader(text: string): Comment | null {
  const m = text.trim().match(COMMENT_HEADER_RE);
  if (!m) return null;
  const parts = m[1].split(' • ').map((p) => p.trim());
  const username = parts.shift() || '';
  if (!username) return null;
  const c: Comment = { username, content: '' };
  for (const p of parts) {
    const pts = p.match(/^(-?\d+) points?$/);
    if (pts) {
      c.karma = parseInt(pts[1], 10);
      continue;
    }
    const gb = p.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
    if (gb) {
      c.date = `${gb[3]}-${gb[2]}-${gb[1]}`;
      continue;
    }
    if (/^\d{4}-\d{2}-\d{2}/.test(p)) c.date = p;
  }
  return c;
}

function stripQuoteMarkers(line: string): { depth: number; text: string } {
  let depth = 0;
  let text = line;
  for (;;) {
    const m = text.match(/^>[ ]?/);
    if (!m) break;
    depth++;
    text = text.slice(m[0].length);
  }
  return { depth, text };
}

// One top-level comment block (between `---` separators): the root comment plus its
// replies, which the export nests as `> ` quotes one level per depth. A reply starts
// wherever a header line appears at a deeper quote level; lines that are not headers
// belong to the comment currently open at their level (extra `>` markers are kept, so a
// quote inside a comment survives).
function parseCommentBlock(block: string): Comment[] {
  interface Node { depth: number; comment: Comment; lines: string[] }
  const roots: Comment[] = [];
  const stack: Node[] = [];
  const finish = (node: Node) => {
    node.comment.content = markdownToHtml(node.lines.join('\n').trim());
  };
  for (const raw of block.split('\n')) {
    const { depth, text } = stripQuoteMarkers(raw);
    const header = parseCommentHeader(text);
    if (header) {
      while (stack.length > 0 && stack[stack.length - 1].depth >= depth) finish(stack.pop()!);
      const parent = stack.length > 0 ? stack[stack.length - 1].comment : null;
      if (parent) (parent.replies ||= []).push(header);
      else roots.push(header);
      stack.push({ depth, comment: header, lines: [] });
      continue;
    }
    if (stack.length === 0) continue; // text before any header: not a comment
    const node = stack[stack.length - 1];
    const extra = Math.max(0, depth - node.depth);
    node.lines.push(('> '.repeat(extra) + text).trimEnd());
  }
  while (stack.length > 0) finish(stack.pop()!);
  return roots;
}

/**
 * Split an exported "# Comments" section back into structured comments (the reverse of
 * contentToMarkdown's comment rendering), so an imported export gets real comments again:
 * shown in the Comments area, counted on the card, and narrated. When the section does
 * not parse as our format, it is left in the body untouched and no comments are returned.
 */
export function splitExportedComments(markdown: string): { body: string; comments: Comment[] } {
  const idx = markdown.search(COMMENTS_HEADING_RE);
  if (idx < 0) return { body: markdown, comments: [] };
  const section = markdown.slice(idx).replace(/^#{1,2} Comments(?: \(\d+\))?[ \t]*\r?\n?/, '');
  const comments = section
    .split(/\r?\n[ \t]*---[ \t]*\r?\n/)
    .flatMap((block) => parseCommentBlock(block.replace(/\r/g, '')));
  if (comments.length === 0) return { body: markdown, comments: [] };
  return { body: markdown.slice(0, idx).trimEnd(), comments };
}

/** What a Markdown import reads from a note's properties. The Add tab and an API token's
 *  text add (backend token-actions.ts) both read a note through these, so they agree. */
export interface NoteProperties {
  title: string;
  author: string;
  published: string; // as written: an ISO date in an export
  tags: string[]; // as written, the type tag included
  source?: string; // http(s) only: `source`, else `alt-source` (an archive mirror), else `url`
  description: string;
}

function metaText(v: string | string[] | undefined): string {
  if (Array.isArray(v)) return v.join(', ');
  return (v || '').trim();
}

export function noteProperties(meta: Record<string, string | string[]>): NoteProperties {
  const rawTags = meta.tags ?? meta.tag;
  const src = metaText(meta.source || meta['alt-source'] || meta.url);
  return {
    title: metaText(meta.title),
    author: metaText(meta.author),
    published: metaText(meta.published || meta.date || meta.published_at),
    tags: Array.isArray(rawTags) ? rawTags : rawTags ? String(rawTags).split(',') : [],
    source: /^https?:\/\//i.test(src) ? src : undefined,
    description: metaText(meta.description),
  };
}

/** A note's first-line `# Heading`, after its properties and summary blocks, or ''. */
export function noteHeading(markdown: string): string {
  const fm = parseFrontmatter(markdown);
  const body = fm ? splitExportedSummary(fm.body).body : markdown;
  return body.match(/^\s*#\s+(.+?)\s*\r?\n/)?.[1].trim() || '';
}

/**
 * A note's body as the item stores it: without its properties, the summary blocks an export
 * opens with (read only after a properties block, which makes a leading code block
 * unambiguous), a first-line `# Title` that repeats `title`, and an exported `# Comments`
 * section, which comes back as structured comments. The rest becomes HTML.
 */
export function readNoteBody(markdown: string, title: string): { html: string; comments: Comment[]; summary?: string; comment_summary?: string } {
  const fm = parseFrontmatter(markdown);
  let body = fm ? fm.body : markdown;
  let summary: string | undefined;
  let commentSummary: string | undefined;
  if (fm) {
    const s = splitExportedSummary(body);
    body = s.body;
    summary = s.summary;
    commentSummary = s.comment_summary;
  }
  body = stripLeadingTitle(body, title);
  const { body: rest, comments } = splitExportedComments(body);
  return { html: markdownToHtml(rest), comments, summary, comment_summary: commentSummary };
}

// Readable Markdown export of an item: Obsidian properties, title, body, comments.
// What Ctrl+A/Ctrl+C *should* give you without the app chrome. Powers the
// "Copy content" action in both the fullscreen player and the library dropdown.
// Needs the FULL item (html_content/transcript/transcript_words), the list payload is not enough.
// The byline/link that used to sit under the title now live in the frontmatter, so
// an import of this text round-trips them as fields instead of body paragraphs.
export interface CopyContentOptions {
  // Put the item's summary at the very top, right under the properties block and before
  // the title, inside a fenced code block. `summaryCodeLabel` is the text after the
  // opening backticks (some Obsidian plugins style blocks by it); empty = a plain block.
  includeSummary?: boolean;
  summaryCodeLabel?: string;
  // Also the comment summary, in its own block at the END of the body, directly above the
  // Comments heading, because that is what it is about (default true; only used when
  // includeSummary is on).
  includeCommentSummary?: boolean;
  // Append the "# Comments" section (default true).
  includeComments?: boolean;
}

// Opens the comment-summary block. Obsidian's callout plugins read a leading `title:` line
// as the callout's own title, so the words become the block's heading instead of a stray
// first line of body text.
const COMMENT_SUMMARY_TITLE = 'title: Comments summary';
// The same block's opening line in exports made before 2026-09-01. Read on import only.
const COMMENT_SUMMARY_MARKER = 'Comments summary:';

function fencedBlock(label: string, body: string): string {
  // A body that itself contains a triple backtick would end the fence early, so use a
  // longer fence in that case (CommonMark allows any length >= 3).
  const longest = Math.max(2, ...Array.from(body.matchAll(/`{3,}/g), (m) => m[0].length));
  const fence = '`'.repeat(longest + 1);
  return `${fence}${label.trim()}\n${body.trim()}\n${fence}`;
}

// One Whisper word with its timing in seconds (the shape stored in transcript_words).
interface TranscriptWord {
  word: string;
  start: number;
  end: number;
}

// Clock time for a transcript marker: "03:02", or "1:03:02" once the audio passes an hour.
function clockTime(seconds: number, withHours: boolean): string {
  const total = Math.max(0, Math.floor(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const two = (n: number) => String(n).padStart(2, '0');
  return withHours ? `${h}:${two(m)}:${two(s)}` : `${two(m)}:${two(s)}`;
}

// Rebuild a podcast transcript FROM its word-level timestamps, as one paragraph per
// minute of audio, each opening with a bold time marker such as `**[03:02]**`. The
// marker shows the true start time of the paragraph's first sentence, never a rounded
// minute, so the reader can trust it for seeking. Only the copied export uses this,
// the player keeps its plain transcript. Sentences are the words joined until closing
// punctuation, the same grouping the backend uses for read-along alignment. This is a
// pure rebuild from the words themselves, no matching against other text (see the
// no-fuzzy-matching rule in CLAUDE.md). Returns null when the data is missing or
// unusable, and the caller then falls back to the plain transcript.
//
// The transcript_words COLUMN is JSONB, so the API delivers a real array at runtime,
// whatever the frontend type annotation says. Mirror the player's robust parsing
// (AudioPlayer.tsx parsedTranscriptWords): accept an array, a JSON string, and a
// double-stringified JSON string.
//
// Marked stretches (the item's highlights, see highlights.ts) come out as ==text==, closed
// and opened again at each sentence end, so no highlight spans two paragraphs.
function joinMarked(tokens: Array<{ text: string; marked: boolean }>): string {
  const out: string[] = [];
  let run: string[] = [];
  const flush = () => {
    if (run.length > 0) out.push(`==${run.join(' ')}==`);
    run = [];
  };
  for (const t of tokens) {
    if (t.marked) run.push(t.text);
    else {
      flush();
      out.push(t.text);
    }
  }
  flush();
  return out.join(' ');
}

function timestampedTranscript(raw: unknown, ranges: MarkRange[] = []): string | null {
  let parsed: unknown = raw;
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed);
      if (typeof parsed === 'string') parsed = JSON.parse(parsed);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(parsed)) return null;
  const words = parsed as TranscriptWord[];

  const sentences: Array<{ start: number; text: string }> = [];
  let current: Array<{ text: string; marked: boolean }> = [];
  let sentenceStart = 0;
  for (const w of words) {
    const token = String(w?.word ?? '').trim();
    if (!token || !Number.isFinite(w?.start)) continue;
    if (current.length === 0) sentenceStart = w.start;
    current.push({ text: token, marked: ranges.length > 0 && rangeIndexAt(ranges, w.start) >= 0 });
    if (/[.!?]["')\]]?$/.test(token)) {
      sentences.push({ start: sentenceStart, text: joinMarked(current) });
      current = [];
    }
  }
  if (current.length > 0) sentences.push({ start: sentenceStart, text: joinMarked(current) });
  if (sentences.length === 0) return null;

  const last = words[words.length - 1];
  const withHours = (Number(last?.end) || Number(last?.start) || 0) >= 3600;

  // A new paragraph starts at the first sentence that crosses the next whole minute.
  const paragraphs: string[] = [];
  let block: string[] = [];
  let blockStart = 0;
  let nextBreak = 0;
  const flush = () => {
    paragraphs.push(`**[${clockTime(blockStart, withHours)}]** ${block.join(' ')}`);
    block = [];
  };
  for (const s of sentences) {
    if (block.length > 0 && s.start >= nextBreak) flush();
    if (block.length === 0) {
      blockStart = s.start;
      nextBreak = Math.floor(s.start / 60) * 60 + 60;
    }
    block.push(s.text);
  }
  if (block.length > 0) flush();
  return paragraphs.join('\n\n');
}

/**
 * Whether a Copy content export carries a "## Transcript" section: podcast episodes whose
 * transcript holds any text. Articles and texts never get the section (their body is the
 * article), even when they have a read-along transcript of generated audio. A transcript of
 * only whitespace counts as none, so the section can never be an empty heading.
 * `GET /api/content/index` answers the same question in SQL as `has_transcript` without
 * reading the transcript: transcripts are never stored whitespace-only (transcription and
 * Wallabag sync store an empty value instead), so there a non-empty value is enough.
 */
export function exportHasTranscript(item: Pick<ContentItem, 'type' | 'transcript'>): boolean {
  return (item.type === 'podcast_episode' || item.type === 'video') && !!item.transcript?.trim();
}

export function contentToMarkdown(item: ContentItem, comments: Comment[], opts: CopyContentOptions = {}): string {
  const lines: string[] = [buildFrontmatter(item, comments)];

  // The article summary sits at the very top, between the properties and the title.
  if (opts.includeSummary && item.summary?.trim()) {
    lines.push('', fencedBlock(opts.summaryCodeLabel || '', item.summary));
  }

  lines.push('', `# ${item.title}`);

  // Podcasts and videos: description first, then the transcript, each only when present
  // (the `content` field is deliberately not used for them). Articles/texts keep the
  // html_content body with the plain-content fallback.
  const body = item.type === 'podcast_episode' || item.type === 'video'
    ? [
        item.description ? htmlToMarkdown(item.description) : '',
        exportHasTranscript(item)
          ? `## Transcript\n\n${(item.transcript_words && timestampedTranscript(item.transcript_words, cleanRanges(item.highlights))) || (item.transcript || '').trim()}`
          : '',
      ].filter(part => part.trim()).map(part => part.trim()).join('\n\n')
    : item.html_content
      ? htmlToMarkdown(item.html_content)
      : (item.content || '');
  if (body.trim()) lines.push('', body.trim());

  // The comment summary belongs with the comments, so it goes directly above the Comments
  // heading. Without comments in the export it simply closes the note.
  if (opts.includeSummary && opts.includeCommentSummary !== false && item.comment_summary?.trim()) {
    lines.push('', fencedBlock(
      opts.summaryCodeLabel || '',
      `${COMMENT_SUMMARY_TITLE}\n\n${item.comment_summary.trim()}`
    ));
  }

  if (opts.includeComments !== false && comments.length > 0) {
    const renderComment = (c: Comment, depth: number): string => {
      const head: string[] = [c.username];
      if (c.karma !== undefined && c.karma !== null) head.push(`${c.karma} points`);
      // In UTC, like the published date above (isoDate), so the browser's Copy content and the
      // server's (the Obsidian import) give the same day wherever they run
      if (c.date) head.push(new Date(c.date).toLocaleDateString('en-GB', { timeZone: 'UTC' }));
      const block = `**${head.join(' • ')}**\n\n${htmlToMarkdown(c.content)}`;
      // Replies become nested Markdown quotes
      const prefixed = depth > 0
        ? block.split('\n').map(l => `${'>'.repeat(depth)} ${l}`.trimEnd()).join('\n')
        : block;
      const replies = (c.replies || []).map(r => renderComment(r, depth + 1));
      return [prefixed, ...replies].join('\n\n');
    };
    // A video lists only YouTube's most relevant comments, while its comment_count is
    // YouTube's total, so its heading counts the listed ones
    const listed = (list: Comment[]): number => list.reduce((n, c) => n + 1 + listed(c.replies || []), 0);
    lines.push('', `# Comments (${item.type === 'video' ? listed(comments) : (item.comment_count || comments.length)})`, '');
    lines.push(comments.map(c => renderComment(c, 0)).join('\n\n---\n\n'));
  }

  return lines.join('\n');
}
