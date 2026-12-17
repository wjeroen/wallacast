// Scratch test for speaker labels: what transcription.ts keeps of DeepInfra's diarized words,
// and the turns the Transcript tab shows (frontend/src/transcript-speakers.ts).
// Run from backend/:  npx tsx scripts/test-transcript-speakers.mts
// Not wired into any build.
import assert from 'node:assert/strict';

const { extractDeepInfraWords } = await import('../src/services/transcription.ts');
const { speakerTurns } = await import('../../frontend/src/transcript-speakers.ts');

// ---- 1. the words keep their speaker as a number -----------------------------------------
// The shape of a Nemotron answer with diarize=true (its DeepInfra schema)
const diarized = extractDeepInfraWords({
  words: [
    { word: 'Hello', start: 0, end: 1, speaker: 'speaker_0' },
    { word: 'World', start: 4, end: 5, speaker: 'speaker_1' },
    { word: 'again', start: 5, end: 6 },
  ],
});
assert.deepEqual(diarized, [
  { word: 'Hello', start: 0, end: 1, speaker: 0 },
  { word: 'World', start: 4, end: 5, speaker: 1 },
  { word: 'again', start: 5, end: 6 },
]);
// Whisper gives no speakers, and the words stay as they were
assert.deepEqual(extractDeepInfraWords({ words: [{ text: 'Hi', start: 0, end: 1 }] }), [{ word: 'Hi', start: 0, end: 1 }]);

// ---- 2. turns, numbered in the order the voices first speak ------------------------------
assert.equal(speakerTurns([{}, {}]), null, 'no labels, no turns');
assert.equal(speakerTurns([{ speaker: 0 }, { speaker: 0 }]), null, 'one voice, no labels');
assert.equal(speakerTurns([{ speaker: 0 }, { speaker: 0, part: 1 }]), null, 'one voice in two parts, no labels');

const turns = speakerTurns([{ speaker: 1 }, { speaker: 1 }, { speaker: 0 }, {}, { speaker: 1 }])!;
assert.deepEqual(turns.map((t) => [t.from, t.to, t.speaker]), [[0, 2, 1], [2, 4, 2], [4, 5, 1]],
  'the first voice is Speaker 1, a word without a label stays in its turn');

// ---- 3. a later part starts its numbers over ---------------------------------------------
const parts = speakerTurns([{ speaker: 0 }, { speaker: 1 }, { speaker: 1, part: 1 }, { speaker: 0 }])!;
assert.deepEqual(parts.map((t) => [t.from, t.speaker, t.newPart]), [[0, 1, false], [1, 2, false], [2, 1, true], [3, 2, false]]);

console.log('ALL TRANSCRIPT SPEAKER CHECKS PASSED');
process.exit(0);
