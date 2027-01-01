// The Google voice that speaks Dutch and French texts (Chirp 3 HD), with the user's own key
// (`google_tts_api_key`). Google speaks 1 million characters a month for free and asks $30 per
// million after that (pricing page, 2026-12-31).

import { getUserSetting } from './ai-providers.js';
import { wholeEnd } from './text-cut.js';
import type { SpokenLanguage } from './narration-language.js';

const VOICES: Partial<Record<SpokenLanguage, { languageCode: string; name: string }>> = {
  nl: { languageCode: 'nl-BE', name: 'nl-BE-Chirp3-HD-Algenib' },
  fr: { languageCode: 'fr-FR', name: 'fr-FR-Chirp3-HD-Algenib' }, // Google has no Belgian French voice
};

/** Google takes at most 5,000 bytes of text in one request. */
export const GOOGLE_MAX_BYTES = 5000;

// What Google calls the reason -> what the user can do about it
const REASONS: Record<string, string> = {
  API_KEY_INVALID: 'Google does not know this key. Copy it again in Settings.',
  BILLING_DISABLED: 'The Google project of this key has no payment card yet.',
  SERVICE_DISABLED: 'Cloud Text-to-Speech is still off in the Google project of this key.',
  API_KEY_SERVICE_BLOCKED: 'This Google key may not speak text. Allow Cloud Text-to-Speech API under its API restrictions.',
};

// Google refuses a sentence of more than a few hundred characters ("This request contains
// sentences that are too long"), for example a list without punctuation. The limit is not in
// its docs, so only a refused text gets these extra periods.
const LONGEST_SENTENCE = 300;

export function withShorterSentences(text: string): string {
  return text.split(/(?<=[.!?])\s+/).map(sentence => {
    const parts: string[] = [];
    let rest = sentence;
    while (rest.length > LONGEST_SENTENCE) {
      const head = rest.slice(0, LONGEST_SENTENCE);
      const pause = Math.max(head.lastIndexOf(', '), head.lastIndexOf('; '), head.lastIndexOf(': '));
      const space = head.lastIndexOf(' ');
      const cut = pause > LONGEST_SENTENCE / 3 ? pause : space > 0 ? space : wholeEnd(rest, LONGEST_SENTENCE);
      parts.push(`${rest.slice(0, cut)}.`);
      rest = rest.slice(cut).replace(/^[,;:]?\s*/, '');
    }
    return [...parts, rest].join(' ');
  }).join(' ');
}

/** A function that turns text into an audio file (Opus) in the voice of this language, or null
 *  without a Google key. */
export async function googleVoiceFor(userId: number, language: SpokenLanguage): Promise<{ name: string; speak: (text: string) => Promise<Buffer> } | null> {
  const voice = VOICES[language];
  const key = (await getUserSetting(userId, 'google_tts_api_key'))?.trim();
  if (!voice || !key) return null;

  const speak = async (text: string, lastTry = false): Promise<Buffer> => {
    const res = await fetch('https://texttospeech.googleapis.com/v1/text:synthesize', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': key },
      body: JSON.stringify({ input: { text }, voice, audioConfig: { audioEncoding: 'OGG_OPUS', sampleRateHertz: 24000 } }),
      signal: AbortSignal.timeout(300_000),
    });
    const data: any = await res.json().catch(() => ({}));
    if (res.ok && data.audioContent) return Buffer.from(data.audioContent, 'base64');

    const said = String(data.error?.message || 'no audio in the answer').slice(0, 300);
    if (res.status === 400 && /sentences? that (are|is) too long/i.test(said) && !lastTry) {
      console.warn(`[GoogleTTS] A sentence is too long for Google, asking again with shorter ones: ${said}`);
      return speak(withShorterSentences(text), true);
    }
    const reason = (data.error?.details || []).map((d: any) => d?.reason).find(Boolean);
    const error: any = new Error(REASONS[reason] || `Google refused the text (${res.status}): ${said}`);
    error.status = res.status; // isProviderBusy() in openai-tts.ts reads it
    throw error;
  };
  return { name: voice.name, speak: text => speak(text) };
}
