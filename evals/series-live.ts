import { writeFileSync } from 'node:fs';
import { prepareBlockedLiveRecord } from '../src/live-preflight.js';

try {
  const [mode, flag, output, ...extra] = process.argv.slice(2);
  if (mode !== '--live' || flag !== '--write' || !output || extra.length) {
    throw new Error('Использование: npm run eval:series -- --live --write <новый-файл.json>');
  }
  const record = prepareBlockedLiveRecord(process.cwd());
  writeFileSync(output, `${JSON.stringify(record, null, 2)}\n`, { flag: 'wx' });
  console.error(`09Б: запуск заблокирован до первого запроса (${record.blockers.join(', ')}); ${record.slots.length} not_started`);
  process.exitCode = 3;
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Не удалось подготовить запуск');
  process.exitCode = 2;
}
