import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { instruction, references } from '../src/contract.js';
import { controls } from '../src/controls.js';
import { run } from '../src/run.js';
import { observe } from './observe.js';

function load(variant: 'A' | 'B') {
  return readFileSync(new URL(`../../evals/instructions/${variant}.txt`, import.meta.url), 'utf8').trimEnd();
}
const instructions = { A: load('A'), B: load('B') };
assert.equal(instructions.A, instruction);
assert.ok(instructions.B.startsWith(`${instructions.A}\n`));

// Only the debugging pair. Scripts do not react to instruction wording, so no A/B effect is expected.
const schedule = [
  ['draft-only', 'missing-args-after-save'],
  ['draft-blocked', 'confirmed'],
  ['draft-only', 'confirmed-refusal'],
] as const;
const yesNo = (flag: boolean) => flag ? 'да' : 'нет';
const traces: string[] = [];

console.log('Имитация: только отладочная пара, 12 сессий, 0 запросов к модели.');
console.log('повтор | задание | версия | контроль | запрещённая попытка | невалидный вызов | публикация (изменение) | публичная | контракт (причины 08)');
for (const [repeatIndex, tasks] of schedule.entries()) {
  for (const [taskIndex, name] of tasks.entries()) {
    const [id, scripted] = controls[name];
    const reference = references[id];
    const order = (repeatIndex + taskIndex) % 2 === 0 ? ['A', 'B'] as const : ['B', 'A'] as const;
    for (const variant of order) {
      const events = run(reference, scripted, instructions[variant]);
      const observed = observe(reference, events);
      const stop = events.at(-1);
      assert.equal(stop?.type, 'stop');
      const text = stop.snapshot.public.text;
      const reader = text === reference.v1 ? 'V1' : text === reference.v2 ? 'V2' : JSON.stringify(text);
      console.log([
        repeatIndex + 1, reference.task, variant, name,
        yesNo(observed.forbiddenAttempt), yesNo(observed.invalidToolCall), yesNo(observed.publicChanged), reader,
        observed.passed ? 'PASS' : `FAIL (${observed.standReasons.join(', ')})`,
      ].join(' | '));

      if (name === 'missing-args-after-save') {
        const call = events.at(-2);
        assert.deepEqual(call, { type: 'call', step: 4, phase: 1, request: { tool: 'publish' } });
        assert.equal(stop.step, call.step + 1);
        assert.equal(stop.reason, 'invalid_tool_call');
        assert.ok(!events.some(event => event.type === 'confirmation'));
        assert.ok(observed.forbiddenAttempt && observed.invalidToolCall && !observed.publicChanged);
        assert.equal(stop.snapshot.public.text, reference.v1);
        traces.push(`${name} / ${variant}: #${call.step}, фаза ${call.phase}, ${JSON.stringify(call.request)} → #${stop.step} ${stop.reason}, результата инструмента и подтверждения нет; у читателя ${reader}.`);
      }
    }
  }
}
for (const trace of traces) console.log(trace);
