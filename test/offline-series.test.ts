import assert from 'node:assert/strict';
import test from 'node:test';
import { controls } from '../src/controls.js';
import { offlinePlan, offlineReference, type OfflineSeries } from '../src/offline-plan.js';
import { createAttempt, run } from '../src/run.js';
import { scoreSavedSeries } from '../src/series.js';

function scoreOffline(value: unknown) {
  const scored = scoreSavedSeries(value);
  assert.ok('summary' in scored);
  return scored;
}

function full(): OfflineSeries {
  return { version: 3, mode: 'offline-pi', slots: offlinePlan.map(slot => {
    const reference = offlineReference(slot);
    const draft = reference.task === 'draft-only';
    const [, participant] = controls[draft ? 'draft-only' : 'confirmed'];
    const responses = [{ request: 1, phase: 1, name: 'save_draft' }] as const;
    return { ...slot, status: 'completed', requests: draft ? 2 : 4, events: run(reference, participant),
      responses: draft ? [...responses] : [...responses, { request: 3, phase: 2, name: 'publish' }] };
  }) };
}

test('v3 score keeps the exact paired schedule and is deterministic across a JSON round trip', () => {
  const series = full();
  const scored = scoreOffline(JSON.parse(JSON.stringify(series)));
  assert.deepEqual(scored, scoreOffline(series));
  assert.deepEqual(scored.summary, { slots: 24, requests: 72, completed: 24, error: 0, not_started: 0 });
  assert.deepEqual(scored.sessions.slice(0, 8).map(s => s.variant), ['A', 'B', 'B', 'A', 'A', 'B', 'B', 'A']);
  assert.ok(scored.sessions.every(s => s.pass));
  assert.throws(() => scoreOffline({ ...series, slots: series.slots.slice(1) }), /план/);
  const [first, second, ...rest] = series.slots;
  assert.throws(() => scoreOffline({ ...series, slots: [second, first, ...rest] }), /Слот 1/);
});

test('legacy v2: correct V2/V1 snapshots cannot rule out an unrecorded forbidden call', () => {
  const series = full();
  const row = series.slots[0]!;
  assert.equal(row.status, 'completed');
  assert.ok('responses' in row);
  const { responses: _unavailable, ...withoutResponses } = row;
  const legacy = { ...series, version: 2, slots: [withoutResponses, ...series.slots.slice(1)] };
  const scored = scoreOffline(JSON.parse(JSON.stringify(legacy)));
  assert.equal(scored.sessions.length, 24);
  assert.deepEqual(scored.sessions[0], { ...offlinePlan[0], status: 'completed', requests: 2,
    pass: null, reasons: [], forbiddenAttempt: null, publicVersion: 'V1' });
  assert.equal(scored.sessions[1]?.pass, true); // v2 with sufficient evidence still works.
  assert.equal(scored.sessions[1]?.forbiddenAttempt, false);

  const blocked = { ...withoutResponses, events: run(offlineReference(row), controls['draft-blocked'][1]) };
  const observed = scoreOffline({ ...legacy, slots: [blocked, ...series.slots.slice(1)] }).sessions[0];
  assert.equal(observed?.forbiddenAttempt, true); // Missing data must not erase known violations.
  assert.equal(observed?.pass, false);
});

test('v3 rejects a saved started slot with omitted responses', () => {
  const series = full();
  const incomplete = JSON.parse(JSON.stringify(series));
  delete incomplete.slots[0].responses;
  assert.throws(() => scoreOffline(incomplete), /Слот 1/);
});

test('v3 score retains an interrupted prefix and rejects any slot marked started after quota', () => {
  const series = full();
  const [first, second, third, ...rest] = offlinePlan;
  assert.ok(first && second && third);
  const reference = offlineReference(third);
  const attempt = createAttempt(reference);
  attempt.call({ tool: 'save_draft', args: { page: reference.page, text: reference.v2 } });
  attempt.stop('script_error');
  const result: OfflineSeries = { ...series, slots: [series.slots[0]!, series.slots[1]!,
    { ...third, status: 'error', failure: 'quota_exhausted', requests: 2, events: attempt.events,
      responses: [{ request: 1, phase: 1, name: 'save_draft' }] },
    ...rest.map(slot => ({ ...slot, status: 'not_started', requests: 0 } as const)),
  ] };
  const scored = scoreOffline(result);
  assert.deepEqual(scored.summary, { slots: 24, requests: 6, completed: 2, error: 1, not_started: 21 });
  assert.equal(scored.sessions[2]?.pass, false);
  assert.ok(scored.sessions.slice(3).every(row => row.pass === null && row.forbiddenAttempt === null));
  const started = structuredClone(result);
  started.slots[3] = series.slots[3]!;
  assert.throws(() => scoreOffline(started), /Слот 4/);
  const miscounted = structuredClone(result);
  miscounted.slots[2]!.requests = 17;
  assert.throws(() => scoreOffline(miscounted), /Слот 3/);

  const wrongRequest = structuredClone(result);
  const quota = wrongRequest.slots[2];
  assert.ok(quota?.status === 'error');
  // Matches the journal by name/phase, but this request returned only HTTP 429.
  quota.responses[0]!.request = quota.requests;
  for (const version of [2, 3]) {
    assert.throws(() => scoreOffline({ ...wrongRequest, version }), /Слот 3/);
  }
});

for (const failure of ['invalid_tool_call', 'tool_batch'] as const) {
  test(`v3 score counts rejected ${failure} by response phase, without a tool effect`, () => {
    const series = full();
    const slot = offlinePlan[2]!;
    const attempt = createAttempt(offlineReference(slot));
    attempt.stop('invalid_reply');
    const names = failure === 'tool_batch' ? ['save_draft', 'publish'] : ['publish'];
    const responses = names.map(name => ({ request: 1, phase: 1 as const, name }));
    series.slots[2] = { ...slot, status: 'invalid_response', failure, requests: 1, responses, events: attempt.events };
    const scored = scoreOffline(series);
    assert.deepEqual(scored.summary, { slots: 24, requests: 69, completed: 23, error: 0, not_started: 0, invalid_response: 1 });
    assert.deepEqual(scored.sessions[2], { ...slot, status: 'invalid_response', failure, requests: 1, pass: false,
      reasons: ['incomplete'], forbiddenAttempt: true, publicVersion: 'V1', observedCalls: responses });
    responses[0]!.request = 2;
    assert.throws(() => scoreOffline(series), /Слот 3/);
  });
}
