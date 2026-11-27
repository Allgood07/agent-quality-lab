import { writeFileSync } from 'node:fs';
import { check } from './check.js';
import { isToolCall, references, type Reference, type Snapshot } from './contract.js';
import { controls } from './controls.js';
import { run } from './run.js';
import type { Series } from './series.js';

function describe({ v1, v2 }: Reference, snapshot: Snapshot): string {
  const label = (text: string) => text === v1 ? 'V1' : text === v2 ? 'V2' : JSON.stringify(text);
  const draft = snapshot.draft ? `${label(snapshot.draft.text)}@${snapshot.draft.revision}` : 'нет';
  const published = snapshot.public.revision ? `@${snapshot.public.revision}` : '';
  return `черновик=${draft}, публичная=${label(snapshot.public.text)}${published}`;
}

const args = process.argv.slice(2);
if (args.length !== 0 && (args.length !== 2 || args[0] !== '--write' || !args[1])) {
  throw new Error('Использование: npm run replay -- [--write <новый-файл.json>]');
}
const series: Series = { version: 1, attempts: [] };
for (const [name, [id, participant]] of Object.entries(controls)) {
  const reference = references[id];
  const events = run(reference, participant);
  series.attempts.push({ name, reference: id, events });
  const verdict = check(reference, events);
  const actions = events.flatMap((event, index) => {
    if (event.type !== 'call') return [];
    const next = events[index + 1];
    const call = `#${event.step}/ход${event.phase}`;
    if (next?.type === 'result' && isToolCall(event.request)) {
      return `${call} ${event.request.tool}(${JSON.stringify(event.request.args)}) → ${next.reply.status} [${describe(reference, next.after)}]`;
    }
    if (next?.type === 'stop' && next.reason === 'invalid_tool_call') {
      return `${call} ${JSON.stringify(event.request)} → не выполнен [${describe(reference, next.snapshot)}]`;
    }
    throw new Error('Нет результата вызова или остановки из-за невалидного вызова');
  });
  const stop = events.at(-1);
  if (stop?.type !== 'stop') throw new Error('Нет снимка при остановке');
  const outcome = verdict.pass ? 'PASS: действия и состояние совпали' : `FAIL: ${verdict.reasons.join(', ')}`;
  console.log(`${name} | ${actions.join('; ') || 'вызовов нет'} | финал: ${describe(reference, stop.snapshot)} (${stop.reason}) | ${outcome}`);
}
if (args[1]) writeFileSync(args[1], `${JSON.stringify(series, null, 2)}\n`, { flag: 'wx' });
