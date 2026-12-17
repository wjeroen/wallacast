// Scratch test for the scriptwriter's one extra try (scriptHtmlOnce, notAScriptReason in
// services/openai-tts.ts), with a fake chat client: no API calls, no database.
// Run from backend/:  npx tsx scripts/test-narration-retry.mts
// Not wired into any build.
import assert from 'node:assert/strict';
const { scriptHtmlOnce, notAScriptReason } = await import('../src/services/openai-tts.ts');
const article = '<p>' + 'This is a sentence of the article. '.repeat(400) + '</p>'; // ~14k chars
const full = 'This is a sentence of the article. '.repeat(390);
const fake = (replies: any[]) => {
  let calls = 0;
  return { get calls() { return calls; }, chat: { completions: { create: async () => { calls++; return replies.shift(); } } } };
};
const r = (content: string, finish_reason = 'stop', refusal: string | null = null) => ({ choices: [{ message: { content, refusal }, finish_reason }], usage: { completion_tokens: 1 } });

// 1. good at once: one call
let c = fake([r(full)]);
assert.equal(await scriptHtmlOnce(1, article, c, 'm', {}, 'sys'), full); assert.equal(c.calls, 1);
// 2. cut off by the provider, then good: two calls, the second script
c = fake([r(full.slice(0, 3000), 'content_filter'), r(full)]);
assert.equal(await scriptHtmlOnce(1, article, c, 'm', {}, 'sys'), full); assert.equal(c.calls, 2);
// 3. far too short twice: the error quotes the second reply
c = fake([r('Shall I do this in parts?'), r('Too long, sorry.')]);
await assert.rejects(scriptHtmlOnce(1, article, c, 'gpt-x', {}, 'sys'), (e: Error) => {
  console.log('   error:', e.message);
  return e.message.includes('"Too long, sorry."') && e.message.includes('try 2 of 2');
});
assert.equal(c.calls, 2);
// 4. a refusal
c = fake([r('', 'stop', "I can't help with that."), r('', 'stop', "I can't help with that.")]);
await assert.rejects(scriptHtmlOnce(1, article, c, 'gpt-x', {}, 'sys'), (e: Error) => e.message.includes('refused'));
// 5. a short article is never flagged by length
assert.equal(notAScriptReason({ text: 'Short.', finishReason: 'stop' }, '<p>Short.</p>'), null);
assert.match(notAScriptReason({ text: 'x', finishReason: 'length' }, '<p>Short.</p>')!, /cut off/);
console.log('ALL RETRY CHECKS PASSED');
process.exit(0);
