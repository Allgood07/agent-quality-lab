import { readFileSync } from 'node:fs';
import { scoreSavedSeries } from './series.js';

try {
  const [file, ...extra] = process.argv.slice(2);
  if (!file || extra.length) throw new Error('Использование: npm run score -- <файл-серии>');
  const data: unknown = JSON.parse(readFileSync(file, 'utf8'));
  console.log(JSON.stringify(scoreSavedSeries(data), null, 2));
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Не удалось оценить серию');
  process.exitCode = 1;
}
