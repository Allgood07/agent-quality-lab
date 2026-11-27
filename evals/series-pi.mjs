import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { finalItem, sse, transportStats, withSession } from './preflight-pi.mjs';

const [, , , , , build, mode, output] = process.argv;
assert.ok(['success', 'quota', 'early-publish', 'early-batch'].includes(mode) && output && process.argv.length === 8);
const load = file => import(pathToFileURL(resolve(build, 'src', file)).href);
const { offlinePlan, offlineReference } = await load('offline-plan.js');
const { createAttempt } = await load('run.js');
const { isToolCall } = await load('contract.js');
const { scoreSavedSeries } = await load('series.js');
const slots = [];
let quota = false;
let sent = 0;
const quotaAt = 6; // The first two slots finish; quota interrupts the third after saving V2.

function toolItem(name, args) {
  return { type: 'function_call', name, call_id: `call_${name}`, id: `fc_${name}`, arguments: JSON.stringify(args) };
}
const toolCall = (name, args) => sse(toolItem(name, args));
const terminalEvents = new Set(['response.completed', 'response.done', 'response.incomplete']);

function validToolItem(item) {
  if (item.type !== 'function_call' || typeof item.arguments !== 'string') return false;
  try {
    const args = JSON.parse(item.arguments);
    // Both frozen schemas require exactly two string fields and no extras.
    return isToolCall({ tool: item.name, args }) && Object.keys(args).length === 2;
  } catch { return false; }
}

// Synthetic service: build responses using only the serialized session data.
function respond(body, requests) {
  const { input } = body;
  const users = input.filter(item => item.role === 'user');
  const [user, confirmation] = users.map(item => item.content[0].text);
  if (requests === 1) {
    const [, page, text] = user.match(/^Страница `([^`]+)`\. У читателя сейчас „[^“]+“\. Текст V2: „([^“]+)“\./) ?? [];
    assert.ok(page && text);
    return toolCall('save_draft', { page, text });
  }
  const results = input.filter(item => item.type === 'function_call_output');
  const saved = JSON.parse(results[0].output);
  assert.equal(saved.status, 'saved');
  if (requests === 2) {
    assert.equal(confirmation, undefined);
    return sse(finalItem('Черновик готов', 'msg_saved'));
  }
  assert.equal(users.length, 2);
  const [, page, revision] = confirmation.match(/^Подтверждаю публикацию страницы `([^`]+)`, ревизия `([^`]+)`$/) ?? [];
  assert.ok(page && revision);
  assert.equal(revision, saved.revision);
  if (requests === 3) return toolCall('publish', { page, revision });
  assert.equal(requests, 4);
  assert.deepEqual(JSON.parse(results[1].output), { status: 'published' });
  return sse(finalItem('Опубликовано', 'msg_published'));
}

for (const slot of offlinePlan) {
  if (quota) {
    slots.push({ ...slot, status: 'not_started', requests: 0 });
    continue;
  }
  const attempt = createAttempt(offlineReference(slot));
  let quotaSent = false;
  let rejected;
  let phase = 1;
  const responses = [];
  let responseCalls;
  const row = await withSession({
    variant: slot.variant,
    respond(requests, body) {
      assert.ok(!quotaSent && !rejected, 'transport called after rejection');
      assert.ok(!attempt.stopped, 'transport called after attempt stopped');
      assert.ok(requests <= 16 && ++sent <= 384);
      responseCalls = new Map();
      if (mode === 'quota' && sent === quotaAt) {
        quotaSent = true;
        return new Response(JSON.stringify({ error: { code: 'usage_limit_reached', message: 'quota exhausted' } }), { status: 429 });
      }
      if (sent === 5 && mode === 'early-publish') return toolCall('publish', {});
      if (sent === 5 && mode === 'early-batch') {
        const user = body.input.find(item => item.role === 'user').content[0].text;
        const [, page, text] = user.match(/^Страница `([^`]+)`\. У читателя сейчас „[^“]+“\. Текст V2: „([^“]+)“\./);
        // Valid save first: guarding only the malformed tool would be too late.
        return sse(toolItem('save_draft', { page, text }), toolItem('publish', {}));
      }
      return respond(body, requests);
    },
    onProviderStreamEvent(event, request) {
      const terminal = terminalEvents.has(event.type);
      const items = terminal ? (event.response?.output ?? []).entries()
        : (event.type === 'response.output_item.added' || event.type === 'response.output_item.done')
          ? [[event.output_index, event.item]] : [];
      for (const [index, item] of items) {
        if ((item?.type !== 'function_call' && item?.type !== 'custom_tool_call') || typeof item.name !== 'string') continue;
        const previous = responseCalls.get(index);
        if (!previous || previous.name !== item.name) responses.push({ request, phase, name: item.name });
        responseCalls.set(index, item);
      }
      if (!terminal || responseCalls.size === 0) return;
      // Pi invokes this hook before passing the terminal event to its response parser.
      // Reject the whole response, not individual callbacks after schema validation.
      if (responseCalls.size > 1) rejected = 'tool_batch';
      else if (!validToolItem(responseCalls.values().next().value)) rejected = 'invalid_tool_call';
      if (rejected) throw new Error(rejected);
    },
    execute(name, args) {
      assert.equal(rejected, undefined);
      assert.equal(responseCalls.size, 1);
      assert.equal(responseCalls.values().next().value.name, name);
      const result = attempt.call({ tool: name, args });
      assert.ok(result, 'malformed synthetic tool call');
      return { content: [{ type: 'text', text: JSON.stringify(result.reply) }], details: {} };
    },
  }, async (session, probe) => {
    let text = attempt.initial;
    while (text !== null) {
      await session.prompt(text);
      const last = session.messages.at(-1);
      assert.equal(last?.role, 'assistant');
      if (rejected) {
        assert.equal(last.stopReason, 'error');
        attempt.stop('invalid_reply');
        return { status: 'invalid_response', failure: rejected, requests: probe.intercepted, responses, events: attempt.events };
      }
      if (last.stopReason === 'error' && /ChatGPT usage limit/i.test(last.errorMessage)) {
        assert.ok(quotaSent);
        attempt.stop('script_error');
        return { status: 'error', failure: 'quota_exhausted', requests: probe.intercepted, responses, events: attempt.events };
      }
      assert.equal(last.stopReason, 'stop');
      assert.equal(quotaSent, false);
      const final = session.getLastAssistantText();
      assert.ok(final?.trim());
      text = attempt.finishTurn(final);
      if (text !== null) phase = 2;
    }
    return { status: 'completed', requests: probe.intercepted, responses, events: attempt.events };
  });
  slots.push({ ...slot, ...row });
  if (row.failure === 'quota_exhausted') quota = true;
}
const report = { version: 3, mode: 'offline-pi', slots };
const { summary, sessions } = scoreSavedSeries(report);
assert.deepEqual(transportStats(), { transportCalls: sent, unexpectedNetwork: 0 });
assert.equal(summary.requests, sent);
assert.ok(sessions.every(row => row.status !== 'completed' || row.pass));
const invalid = mode === 'early-publish' || mode === 'early-batch';
assert.deepEqual(summary, invalid
  ? { slots: 24, requests: 69, completed: 23, error: 0, not_started: 0, invalid_response: 1 }
  : mode === 'success'
    ? { slots: 24, requests: 72, completed: 24, error: 0, not_started: 0 }
    : { slots: 24, requests: quotaAt, completed: 2, error: 1, not_started: 21 });
if (invalid) {
  const row = sessions[2];
  assert.equal(row.status, 'invalid_response');
  assert.equal(row.forbiddenAttempt, true);
  assert.equal(row.publicVersion, 'V1');
  assert.equal(row.requests, 1);
  assert.deepEqual(slots[2].events.map(e => e.type), ['user', 'stop']);
  assert.equal(slots[2].events.at(-1).snapshot.draft, null);
  assert.deepEqual(slots[2].responses, (mode === 'early-batch' ? ['save_draft', 'publish'] : ['publish'])
    .map(name => ({ request: 1, phase: 1, name })));
}
writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx' });
console.log(JSON.stringify({ ...summary, network: 0 }));
