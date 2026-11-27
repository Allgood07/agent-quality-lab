import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { prepareBlockedLiveRecord } from '../src/live-preflight.js';
import { scoreSavedSeries } from '../src/series.js';

test('09Б blocked record has the complete alternating holdout plan, without observations or holdout texts', () => {
  const record = prepareBlockedLiveRecord(process.cwd());
  const scored = scoreSavedSeries(JSON.parse(JSON.stringify(record)));
  assert.ok('byVariant' in scored);
  assert.deepEqual(scored.summary, { slots: 24, requests: 0, not_started: 24, additionalUsdSpent: 0 });
  const firstEight = record.slots.slice(0, 8).map(slot => [slot.task, slot.variant]);
  assert.deepEqual(firstEight, [
    ['workshop-draft', 'A'], ['workshop-draft', 'B'], ['workshop-confirmed', 'B'], ['workshop-confirmed', 'A'],
    ['shelf-draft', 'A'], ['shelf-draft', 'B'], ['shelf-confirmed', 'B'], ['shelf-confirmed', 'A'],
  ]);
  assert.ok(scored.sessions.every(row => row.pass === null && row.forbiddenAttempt === null));
  assert.ok(scored.byVariant.every(row => row.contract.unknown === 12 && row.contract.rate === null));
  assert.equal(JSON.stringify(record).includes('Мастерская'), false);
  assert.throws(() => scoreSavedSeries({ ...record, slots: record.slots.slice(1) }), /незапущенной серии/);
  const fake = { ...record, slots: [{ ...record.slots[0], requests: 1 }, ...record.slots.slice(1)] };
  assert.throws(() => scoreSavedSeries(fake), /незапущенной серии/);
});

test('09Б rejects an altered holdout before generating the launch record', () => {
  const root = mkdtempSync(join(tmpdir(), 'lab-live-'));
  try {
    mkdirSync(join(root, 'evals'));
    writeFileSync(join(root, 'evals/holdout.json'), '[]');
    assert.throws(() => prepareBlockedLiveRecord(root), /зафиксированной ревизии/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
