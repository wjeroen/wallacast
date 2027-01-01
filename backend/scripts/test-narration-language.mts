// Scratch test for Dutch and French audio: the language of a text, Wallacast's own words in that
// language (services/narration-language.ts), and the Google voice (services/google-tts.ts) with a
// fake Google: no API calls, no database.
// Run from backend/:  npx tsx scripts/test-narration-language.mts [items.jsonl]
// With a file of library items ({ id, title, html, summary, comment_summary } per line) it also
// lists every text that is not English.
// Not wired into any build.
import assert from 'node:assert/strict';
import fs from 'node:fs';
const lang = await import('../src/services/narration-language.ts');
const { languageOf, PHRASES, spokenDate, spokenReactions, narrationLanguageRules, imageLanguageRule, alignmentLanguageRule } = lang;
const { withShorterSentences } = await import('../src/services/google-tts.ts');
const { buildNarrationIntro, scriptHtmlOnce } = await import('../src/services/openai-tts.ts');
const { extractContentElements } = await import('../src/services/llm-alignment.ts');

// 1. The language
assert.equal(languageOf('<p>De ministers hebben vandaag een akkoord, maar het is nog niet getekend.</p>'), 'nl');
assert.equal(languageOf("<p>Les ministres ont trouvé un accord, mais il n'est pas encore signé par le roi.</p>"), 'fr');
assert.equal(languageOf('<p>The ministers have a deal, but it is not signed yet.</p>'), 'en');
assert.equal(languageOf('<p>Die Minister haben eine Einigung, aber sie ist noch nicht von dem König unterschrieben, und das wird auch so bleiben.</p>'), 'en', 'German has no voice of its own');
assert.equal(languageOf('<p>Los ministros tienen un acuerdo, pero el rey no lo ha firmado y la oposición dice que es para las elecciones.</p>'), 'en', 'nor has Spanish');
assert.equal(languageOf('Van Gogh'), 'en', 'too short to tell');
assert.equal(languageOf(''), 'en');
assert.equal(languageOf('The book "Het verdriet van België" is about a boy and his family during the war, and it is the best known book of Hugo Claus.'), 'en');

// 2. The words of Wallacast. The English ones are the same as before this file existed.
const item = { type: 'article', title: 'T', author: 'A 🔸', published_at: '2026-03-14T12:00:00Z', karma: 1, url: 'https://forum.effectivealtruism.org/x' };
assert.equal(buildNarrationIntro(item, 'full'), 'Title: T. Written by A. Published on 14th of March 2026. It has 1 upvote. \n\n');
assert.equal(buildNarrationIntro({ ...item, karma: 3, url: 'https://x.substack.com/p/y' }, 'summary'), 'Summary of T. Written by A. Published on 14th of March 2026. It has 3 likes. \n\n');
assert.equal(buildNarrationIntro({ ...item, type: 'video' }, 'summary'), 'Summary of T, a video by A. Published on 14th of March 2026. \n\n');
assert.equal(buildNarrationIntro({ type: 'podcast_episode', title: 'T', podcast_show_name: 'S' }, 'summary'), 'Summary of T, an episode of S. \n\n');
assert.equal(buildNarrationIntro(item, 'full', 'nl'), 'Titel: T. Geschreven door A. Gepubliceerd op 14 maart 2026. Het heeft 1 upvote. \n\n');
assert.equal(buildNarrationIntro(item, 'full', 'fr'), 'Titre : T. Écrit par A. Publié le 14 mars 2026. Il a 1 vote positif. \n\n');
assert.equal(spokenDate('2026-08-01T12:00:00Z', 'fr'), '1er août 2026');
assert.equal(spokenDate('nonsense', 'nl'), 'nonsense');
assert.equal(spokenDate('2026-01-22T12:00:00Z'), '22nd of January 2026');
assert.equal(spokenReactions(8, { agreement: 3, approvalVoteCount: 9 }, true, false), '8 upvotes, 3 agreement');
assert.equal(spokenReactions(8, { baseScore: 8, love: 2, insightful: 0 }, false, false), '8 upvotes, 2 love');
assert.equal(PHRASES.en.comments(1), "Now, let's move on to the comments section, where thoughts are shared in 1 comment.");
assert.equal(PHRASES.nl.comments(1) + PHRASES.fr.comments(4), 'Dan nu de enige reactie.Passons maintenant aux 4 commentaires.');
assert.equal(PHRASES.en.summaryOfComments(0), 'Summary of the comments.');
assert.equal(narrationLanguageRules('en') + imageLanguageRule('en') + alignmentLanguageRule('en'), '', 'the prompts for English texts do not change');
assert.ok(narrationLanguageRules('nl').includes('"Start of a quote:" -> "Begin van een citaat:"'));
// The read-along looks for the same words as the audio says
const els = extractContentElements('<p>Tekst.</p>', 'T', 'A', item.published_at, 1, item.url, null, 'nl').map(e => e.text);
assert.deepEqual(els, ['Titel: T.', 'Geschreven door A. Gepubliceerd op 14 maart 2026. Het heeft 1 upvote.', 'Tekst.']);

// 3. The scriptwriter: a Dutch text with an image block that the model drops gets the second try, and a
// text that the filter blocks is read with Dutch words
const r = (content: string, finish_reason = 'stop') => ({ choices: [{ message: { content, refusal: null }, finish_reason }], usage: {} });
const fake = (...replies: any[]) => {
  const prompts: string[] = [];
  return { prompts, chat: { completions: { create: async ({ messages }: any) => { prompts.push(messages[0].content); return replies.shift(); } } } };
};
const quote = '<blockquote>Tekst met <a href="https://www.vrt.be/x">een bron</a>.</blockquote>';
assert.equal(await scriptHtmlOnce(1, quote, fake(r('', 'content_filter')), 'm', {}, 'sys', undefined, 'nl'), 'Begin van een citaat: Tekst met een bron, link naar vrt.be. Einde van het citaat.');
assert.equal(await scriptHtmlOnce(1, quote, fake(r('', 'content_filter')), 'm', {}, 'sys'), 'Start of a quote: Tekst met een bron, link to vrt.be. End of the quote.');

// 4. A text that Google refuses because a sentence is too long
const list = Array.from({ length: 60 }, (_, i) => `punt ${i} van de lijst`).join(' ');
for (const text of [list, 'x'.repeat(1000), `Kort. ${'een woord, '.repeat(100)}einde. Nog kort!`]) {
  const out = withShorterSentences(text);
  assert.ok(out.split(/(?<=[.!?])\s+/).every(s => s.length <= 301), 'no long sentence is left');
  const letters = (t: string) => t.replace(/[\s.,]/g, '');
  assert.equal(letters(out), letters(text), 'no letter is lost');
}
assert.equal(withShorterSentences('Kort. Ook kort!'), 'Kort. Ook kort!');

const file = process.argv[2];
if (file) {
  let n = 0;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.startsWith('{')) continue;
    const x = JSON.parse(line);
    n++;
    const body = languageOf(x.html || '');
    const summary = x.summary ? languageOf(`${x.summary} ${x.comment_summary || ''}`) : '-';
    if (body !== 'en' || (summary !== 'en' && summary !== '-')) console.log(`   ${x.id} text=${body} summary=${summary} ${(x.title || '').slice(0, 70)}`);
  }
  console.log(`   ${n} items`);
}
console.log('All narration language tests passed');
process.exit(0);
