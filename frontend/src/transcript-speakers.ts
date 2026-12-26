// Speaker turns of a transcript, for the "Speaker 1" lines of the Transcript tab.
//
// A model that labels speakers (Nemotron, see backend/src/services/transcription.ts) gives each
// word a `speaker` number. The numbers are the model's own, so they are renumbered here in the
// order the voices first speak: the first voice is always Speaker 1. A long episode is
// transcribed in parts, and the numbers of a part are its own (the first word of a later part
// carries `part`), so the numbering starts over at each part.

export interface SpeakerWord {
  speaker?: number;
  part?: number;
}

export interface SpeakerTurn {
  /** Index of the turn's first word */
  from: number;
  /** Index after the turn's last word */
  to: number;
  /** 1, 2, ... within its part */
  speaker: number;
  /** The turn opens a later part of the transcript: its speaker numbers start over */
  newPart: boolean;
}

/** The turns, or null when the words carry no speakers or only one voice speaks. */
export function speakerTurns(words: SpeakerWord[]): SpeakerTurn[] | null {
  if (!words.some((w) => typeof w.speaker === 'number')) return null;

  const turns: SpeakerTurn[] = [];
  let numbers = new Map<number, number>();
  let current: SpeakerTurn | null = null;
  let maxSpeaker = 0;

  words.forEach((w, i) => {
    const newPart = typeof w.part === 'number' && i > 0;
    if (newPart) {
      numbers = new Map();
    }
    let speaker = current && !newPart ? current.speaker : 1;
    if (typeof w.speaker === 'number') {
      if (!numbers.has(w.speaker)) numbers.set(w.speaker, numbers.size + 1);
      speaker = numbers.get(w.speaker)!;
    }
    maxSpeaker = Math.max(maxSpeaker, speaker);
    if (!current || newPart || speaker !== current.speaker) {
      if (current) current.to = i;
      current = { from: i, to: words.length, speaker, newPart };
      turns.push(current);
    }
  });

  // A monologue needs no labels
  if (maxSpeaker <= 1) return null;
  return turns;
}
