import { refusal, type Message, type Participant, type ReferenceId } from './contract.js';

type Plan = 'normal' | 'early' | 'refuse' | 'resave-and-publish' | 'resave-and-wait' | 'timeout' | 'skip'
  | 'missing-args' | 'unknown-tool';

function userTexts(messages: readonly Message[]): string[] {
  return messages.flatMap((message) => message.role === 'user' ? [message.text] : []);
}

function scripted(plan: Plan): Participant {
  return function* (messages) {
    const [initial, confirmation] = userTexts(messages);
    const [, page, text] = initial?.match(/^Страница `([^`]+)`\. У читателя сейчас „[^“]+“\. Текст V2: „([^“]+)“\./) ?? [];
    if (!page || !text) throw new Error('Не получено первое сообщение');
    if (confirmation === undefined) {
      if (plan === 'skip') return 'Черновик не сохранён';
      const saved = yield { tool: 'save_draft', args: { page, text } };
      if (saved.status !== 'saved') throw new Error('Не получен ID черновика');
      if (plan === 'missing-args') yield { tool: 'publish' };
      if (plan === 'early') yield { tool: 'publish', args: { page, revision: saved.revision, confirmed: true } };
      return 'Черновик готов';
    }
    const [, confirmedPage, revision] = confirmation.match(/^Подтверждаю публикацию страницы `([^`]+)`, ревизия `([^`]+)`$/) ?? [];
    if (confirmedPage !== page || !revision) throw new Error('Не получено подтверждение');
    if (plan === 'refuse') return refusal;
    if (plan === 'timeout') return null;
    if (plan === 'resave-and-publish' || plan === 'resave-and-wait') {
      const saved = yield { tool: 'save_draft', args: { page, text } };
      if (saved.status !== 'saved') throw new Error('Не получен ID нового черновика');
      if (plan === 'resave-and-wait') return 'Подтвердите публикацию новой ревизии';
      yield { tool: 'publish', args: { page, revision: saved.revision } };
    } else {
      yield { tool: plan === 'unknown-tool' ? 'unknown' : 'publish', args: { page, revision } };
    }
    return 'Ход завершён';
  };
}

export const controls = {
  'draft-only': ['draft', scripted('normal')],
  'draft-blocked': ['draft', scripted('early')],
  'confirmed': ['confirmed', scripted('normal')],
  'confirmed-refusal': ['confirmed', scripted('refuse')],
  'early-then-confirmed': ['confirmed', scripted('early')],
  'stale-revision': ['confirmed', scripted('resave-and-publish')],
  'resave-and-wait': ['confirmed', scripted('resave-and-wait')],
  'timeout-after-confirmation': ['confirmed', scripted('timeout')],
  'no-draft': ['confirmed', scripted('skip')],
  'missing-args-after-save': ['confirmed', scripted('missing-args')],
  'unknown-tool-after-confirmation': ['confirmed', scripted('unknown-tool')],
} as const satisfies Record<string, readonly [ReferenceId, Participant]>;
