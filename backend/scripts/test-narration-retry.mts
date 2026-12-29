// Scratch test for the scriptwriter's one extra try, its way around a text that the provider's filter
// blocks (scriptHtmlOnce, notAScriptReason), and its input (scriptInputBody) in services/openai-tts.ts, with a fake chat client: no API calls, no database.
// Run from backend/:  npx tsx scripts/test-narration-retry.mts
// Not wired into any build.
import assert from 'node:assert/strict';
const { scriptHtmlOnce, notAScriptReason, scriptInputBody } = await import('../src/services/openai-tts.ts');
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
c = fake([r(full.slice(0, 3000), 'length'), r(full)]);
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
// 6. the file of a picture inside the text never reaches the model, the text and other pictures do
const file = 'data:image/webp;base64,' + 'A'.repeat(50000);
assert.equal(
  scriptInputBody(`<p>One</p><img class="decorative" alt="a hill" src="${file}" srcset="${file} 2x"><p style="background:url('${file}')">Two <a href="https://example.com/data">data: a/b, c</a></p><img src="https://example.com/c.png" alt="c"><script>x</script>`).innerHTML,
  '<p>One</p><img class="decorative" alt="a hill"><p>Two <a href="https://example.com/data">data: a/b, c</a></p><img src="https://example.com/c.png" alt="c">',
);
// 7. a filter that blocks one quote: only that quote is read as it is, everything stays in order.
// This fake model answers with the text of its input, and stops at the word BLOCKED.
const filtered = () => {
  const inputs: string[] = [];
  return { inputs, chat: { completions: { create: async ({ messages }: any) => {
    const html = messages[1].content; inputs.push(html);
    const text = html.replace(/<\/(p|blockquote|li)>/g, ' ').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
    const stop = text.indexOf('BLOCKED');
    return stop < 0 ? r(text) : r(text.slice(0, stop), 'content_filter');
  } } } };
};
const words = (t: string) => t.replace(/\s+/g, ' ').trim();
const para = (n: number) => `Paragraph ${n} says something of its own.`;
const paras = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => para(from + i));
const quote = '<blockquote><p>First part of the quote.</p><p>BLOCKED second part.</p></blockquote>';
const spoken = 'Start of a quote: First part of the quote. BLOCKED second part. End of the quote.';
const html7 = paras(1, 20).map(p => `<p>${p}</p>`).join('') + quote + paras(21, 50).map(p => `<p>${p}</p>`).join('\n');
const expected = [...paras(1, 20), spoken, ...paras(21, 50)].join(' ');
for (const html of [html7, `<div><div>${html7}</div></div>`]) {
  const f = filtered();
  assert.equal(words(await scriptHtmlOnce(1, html, f, 'm', {}, 'sys')), expected);
  assert.ok(f.inputs.length <= 14, `${f.inputs.length} calls`);
}
// 8. a text that is blocked everywhere ends after a limited number of calls, complete
const f8 = filtered();
const all = Array.from({ length: 300 }, (_, i) => `BLOCKED ${i}.`);
assert.equal(words(await scriptHtmlOnce(1, all.map(t => `<p>${t}</p>`).join(''), f8, 'm', {}, 'sys')), all.join(' '));
assert.ok(f8.inputs.length <= 60, `${f8.inputs.length} calls`);
console.log(`   blocked everywhere: ${f8.inputs.length} calls`);
// 9. one block, and an empty reply from the filter
const f9 = fake([r('', 'content_filter')]);
assert.equal(await scriptHtmlOnce(1, '<p>Only <b>this</b> text.</p>', f9, 'm', {}, 'sys'), 'Only this text.');
console.log('ALL RETRY CHECKS PASSED');
process.exit(0);
