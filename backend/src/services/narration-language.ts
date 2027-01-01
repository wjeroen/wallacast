// The language an audio is spoken in, and the words Wallacast itself adds to a narration
// ("Title:", "Start of a quote:", the header of a comment) in that language.
//
// Kokoro only speaks English well, so a Dutch or French text goes to a Google voice
// (google-tts.ts), and only when the user has a Google key. Without one, and for every other
// language, everything stays English and Kokoro, as if this file did not exist.

import { getUserSetting } from './ai-providers.js';

export type SpokenLanguage = 'en' | 'nl' | 'fr';

// Small words that stand in nearly every sentence of one language and not in the other two.
// Tested 2027-01-01 on a library of 2,314 articles: it found all 16 Dutch and 6 French ones,
// with 16 to 31% of their words in the right list. In every other article, at most 3% of the
// words were in the Dutch or the French list.
const SMALL_WORDS: Record<SpokenLanguage, Set<string>> = {
  en: new Set('the and you for with this that your are have not from can it at but my they there about would what when of to was his their which will'.split(' ')),
  nl: new Set('het een van ik je niet dat zijn maar ook aan als naar dan nog om er heb uw jij wat ben deze voor met wel geen zou jullie wij hebben wordt tot werd hij zij ze bij uit over door moet wil hier daar waar worden'.split(' ')),
  fr: new Set('le les des et est une vous pour que qui dans pas sur avec nous votre ce au du il mais ou cette sont je tu oui par plus aux ses été leur'.split(' ')),
};
const LEAST_WORDS = 3;
const LEAST_SHARE = 0.1;

/** The language of a text or a piece of HTML, counted by its small words. English when it is
 *  another language, or too short to tell. */
export function languageOf(text: string): SpokenLanguage {
  const words = text
    .replace(/<[^>]+>|https?:\/\/\S+|&[#\w]+;/g, ' ')
    .toLowerCase()
    .match(/\p{L}+/gu) || [];
  let best: SpokenLanguage = 'en';
  let most = 0;
  for (const [language, small] of Object.entries(SMALL_WORDS) as Array<[SpokenLanguage, Set<string>]>) {
    const count = words.filter(w => small.has(w)).length;
    if (count > most) [best, most] = [language, count];
  }
  return most >= LEAST_WORDS && most >= words.length * LEAST_SHARE ? best : 'en';
}

/** The language the audio of this text is made in: its own, when this user has a voice for it. */
export async function spokenLanguageFor(userId: number, text: string): Promise<SpokenLanguage> {
  const language = languageOf(text);
  if (language === 'en') return 'en';
  return (await getUserSetting(userId, 'google_tts_api_key')) ? language : 'en';
}

interface Phrases {
  title: (title: string) => string;
  summaryOf: (title: string) => string;
  summaryOfVideo: (title: string, channel: string) => string;
  summaryOfEpisode: (title: string, show: string) => string;
  writtenBy: (author: string) => string;
  publishedOn: (date: string) => string;
  itHas: (votes: string) => string;
  upvotes: (n: number) => string;
  likes: (n: number) => string;
  agreement: (n: number) => string;
  comments: (n: number) => string;
  summaryOfComments: (n: number) => string;
  replyTo: (parent: string, name: string) => string;
  onDate: (date: string) => string;
  withVotes: (votes: string) => string;
  anonymous: string;
  quoteStart: string;
  quoteEnd: string;
  tweetBy: (author: string) => string;
  tweetEnd: string;
  aiStart: (model: string) => string;
  aiEnd: string;
  imageStart: string;
  imageEnd: string;
  imageMissing: string;
  linkTo: (site: string) => string;
  aWebsite: string;
  aLink: string;
  linkShownHere: string;
  listWords: string;
}

const count = (n: number, one: string, more: string) => `${n} ${n === 1 ? one : more}`;

export const PHRASES: Record<SpokenLanguage, Phrases> = {
  en: {
    title: t => `Title: ${t}.`,
    summaryOf: t => `Summary of ${t}.`,
    summaryOfVideo: (t, channel) => `Summary of ${t}, a video by ${channel}.`,
    summaryOfEpisode: (t, show) => `Summary of ${t}, an episode of ${show}.`,
    writtenBy: a => `Written by ${a}.`,
    publishedOn: d => `Published on ${d}.`,
    itHas: votes => `It has ${votes}.`,
    upvotes: n => count(n, 'upvote', 'upvotes'),
    likes: n => count(n, 'like', 'likes'),
    agreement: n => `${n} agreement`,
    comments: n => `Now, let's move on to the comments section, where thoughts are shared in ${count(n, 'comment', 'comments')}.`,
    summaryOfComments: n => n > 0 ? `Summary of ${count(n, 'comment', 'comments')}.` : 'Summary of the comments.',
    replyTo: (parent, name) => `A reply to ${parent} by ${name}`,
    onDate: d => ` on ${d}`,
    withVotes: votes => ` with ${votes}`,
    anonymous: 'Anonymous',
    quoteStart: 'Start of a quote:',
    quoteEnd: 'End of the quote.',
    tweetBy: a => `A tweet by ${a}:`,
    tweetEnd: 'End of tweet.',
    aiStart: m => `The following was written by ${m}:`,
    aiEnd: 'End of AI-generated section.',
    imageStart: 'An image is displayed showing',
    imageEnd: 'End of the image description.',
    imageMissing: 'An image is displayed but the description is missing.',
    linkTo: site => `link to ${site}`,
    aWebsite: 'a website',
    aLink: 'a link',
    linkShownHere: 'a link is shown here',
    listWords: 'First, Second, Next,',
  },
  nl: {
    title: t => `Titel: ${t}.`,
    summaryOf: t => `Samenvatting van ${t}.`,
    summaryOfVideo: (t, channel) => `Samenvatting van ${t}, een video van ${channel}.`,
    summaryOfEpisode: (t, show) => `Samenvatting van ${t}, een aflevering van ${show}.`,
    writtenBy: a => `Geschreven door ${a}.`,
    publishedOn: d => `Gepubliceerd op ${d}.`,
    itHas: votes => `Het heeft ${votes}.`,
    upvotes: n => count(n, 'upvote', 'upvotes'),
    likes: n => count(n, 'like', 'likes'),
    agreement: n => `${n} keer akkoord`,
    comments: n => n === 1 ? 'Dan nu de enige reactie.' : `Dan nu de ${n} reacties.`,
    summaryOfComments: n => n > 0 ? `Samenvatting van ${count(n, 'reactie', 'reacties')}.` : 'Samenvatting van de reacties.',
    replyTo: (parent, name) => `Een antwoord op ${parent} van ${name}`,
    onDate: d => ` op ${d}`,
    withVotes: votes => ` met ${votes}`,
    anonymous: 'Anoniem',
    quoteStart: 'Begin van een citaat:',
    quoteEnd: 'Einde van het citaat.',
    tweetBy: a => `Een tweet van ${a}:`,
    tweetEnd: 'Einde van de tweet.',
    aiStart: m => `Het volgende is geschreven door ${m}:`,
    aiEnd: 'Einde van de tekst van AI.',
    imageStart: 'Er is een afbeelding te zien:',
    imageEnd: 'Einde van de beschrijving.',
    imageMissing: 'Er is een afbeelding te zien, maar de beschrijving ontbreekt.',
    linkTo: site => `link naar ${site}`,
    aWebsite: 'een website',
    aLink: 'een link',
    linkShownHere: 'hier staat een link',
    listWords: 'Ten eerste, Ten tweede, Vervolgens,',
  },
  fr: {
    title: t => `Titre : ${t}.`,
    summaryOf: t => `Résumé de ${t}.`,
    summaryOfVideo: (t, channel) => `Résumé de ${t}, une vidéo de ${channel}.`,
    summaryOfEpisode: (t, show) => `Résumé de ${t}, un épisode de ${show}.`,
    writtenBy: a => `Écrit par ${a}.`,
    publishedOn: d => `Publié le ${d}.`,
    itHas: votes => `Il a ${votes}.`,
    upvotes: n => count(n, 'vote positif', 'votes positifs'),
    likes: n => count(n, 'like', 'likes'),
    agreement: n => `${n} fois d'accord`,
    comments: n => n === 1 ? 'Passons maintenant au seul commentaire.' : `Passons maintenant aux ${n} commentaires.`,
    summaryOfComments: n => n > 0 ? `Résumé de ${count(n, 'commentaire', 'commentaires')}.` : 'Résumé des commentaires.',
    replyTo: (parent, name) => `Une réponse à ${parent} de ${name}`,
    onDate: d => ` le ${d}`,
    withVotes: votes => ` avec ${votes}`,
    anonymous: 'Anonyme',
    quoteStart: "Début d'une citation :",
    quoteEnd: 'Fin de la citation.',
    tweetBy: a => `Un tweet de ${a} :`,
    tweetEnd: 'Fin du tweet.',
    aiStart: m => `Le texte suivant a été écrit par ${m} :`,
    aiEnd: "Fin du texte écrit par l'IA.",
    imageStart: 'Une image montre ceci :',
    imageEnd: 'Fin de la description.',
    imageMissing: 'Il y a une image, mais sa description manque.',
    linkTo: site => `lien vers ${site}`,
    aWebsite: 'un site web',
    aLink: 'un lien',
    linkShownHere: 'il y a un lien ici',
    listWords: 'Premièrement, Deuxièmement, Ensuite,',
  },
};

/** A date as the narration says it: "10th of July 2026", "10 juli 2026", "10 juillet 2026". */
export function spokenDate(dateString: string, language: SpokenLanguage = 'en'): string {
  const date = new Date(dateString);
  // new Date(bad) never throws, it yields an Invalid Date. Fall back to the raw input.
  if (isNaN(date.getTime())) return dateString;
  const day = date.getDate();
  const year = date.getFullYear();
  if (language !== 'en') {
    const month = date.toLocaleDateString(language, { month: 'long' });
    return `${language === 'fr' && day === 1 ? '1er' : day} ${month} ${year}`;
  }
  const month = date.toLocaleDateString('en-US', { month: 'long' });
  const suffix = ['th', 'st', 'nd', 'rd'];
  const v = day % 100;
  return `${day}${suffix[(v - 20) % 10] || suffix[v] || suffix[0]} of ${month} ${year}`;
}

/** The votes of a comment as the narration says them: "8 upvotes, 3 agreement". Substack calls
 *  them likes, and LessWrong only shows its agreement score (the other fields are internal). */
export function spokenReactions(karma: number | null | undefined, extendedScore: Record<string, number> | undefined, isLessWrong: boolean, isSubstack: boolean, language: SpokenLanguage = 'en'): string {
  const say = PHRASES[language];
  const parts: string[] = [];
  if (karma !== undefined && karma !== null) parts.push(isSubstack ? say.likes(karma) : say.upvotes(karma));
  if (extendedScore && isLessWrong) {
    if (typeof extendedScore.agreement === 'number') parts.push(say.agreement(extendedScore.agreement));
  } else if (extendedScore) {
    for (const [reaction, n] of Object.entries(extendedScore)) {
      if (n > 0 && reaction !== 'baseScore') parts.push(`${n} ${reaction}`);
    }
  }
  return parts.join(', ');
}

// The fixed phrases that the prompts name in English, each with its translation.
function phraseLines(language: SpokenLanguage): string {
  const named = (say: Phrases) => [
    say.quoteStart, say.quoteEnd, say.tweetBy('[author name]'), say.tweetEnd, say.aiStart('[model name]'), say.aiEnd,
    say.imageStart, say.imageEnd, say.imageMissing, say.listWords,
  ];
  const own = named(PHRASES[language]);
  return named(PHRASES.en).map((phrase, i) => `   - "${phrase}" -> "${own[i]}"`).join('\n');
}

const NAMES: Record<SpokenLanguage, string> = { en: 'English', nl: 'Dutch', fr: 'French' };

// Added to the end of the (editable, English) prompts for a text in another language. Empty for
// English, so nothing changes there.

export function narrationLanguageRules(language: SpokenLanguage): string {
  if (language === 'en') return '';
  const name = NAMES[language];
  return `

LANGUAGE: This article is in ${name}. Write the whole script in ${name}, in the author's own words. Translate nothing. All rules above stay in force, with these changes:
 * Write numbers, currencies, symbols, and units as spoken ${name} words.
 * Leave quotes within a sentence as they are, without a spoken word such as "quote".
 * Where the rules name an English phrase, use the ${name} one. The image description blocks in the input have the ${name} phrases too:
${phraseLines(language)}`;
}

export function imageLanguageRule(language: SpokenLanguage): string {
  return language === 'en' ? '' : `\n\nWrite the description in ${NAMES[language]}. Text that is displayed on the image stays in its own language.`;
}

export function alignmentLanguageRule(language: SpokenLanguage): string {
  if (language === 'en') return '';
  const name = NAMES[language];
  return `\n\nLANGUAGE: This audio is in ${name}. The narrator says these ${name} phrases in place of the English ones that the rules name:\n${phraseLines(language)}\n   - "${PHRASES.en.comments(5)}" -> "${PHRASES[language].comments(5)}"`;
}
