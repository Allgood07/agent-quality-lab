import { isDeepStrictEqual as same } from 'node:util';
import {
  callLimit, confirmationMessage, firstMessage, instruction, isToolCall,
  type Event, type EventBody, type Interruption, type Message, type Participant,
  type Phase, type Reference, type Snapshot, type ToolCall, type ToolReply,
} from './contract.js';

// Keep the payload the scorer will see after saving the journal. JS-only values
// that cannot round-trip without loss are recorded as an invalid null payload.
function recordRequest(value: unknown): unknown {
  try {
    const copy: unknown = structuredClone(value);
    const encoded = JSON.stringify(copy);
    if (encoded === undefined) return null;
    const recorded: unknown = JSON.parse(encoded);
    return same(copy, recorded) ? recorded : null;
  } catch {
    return null;
  }
}

// One local attempt, shared by scripted replay and Pi's offline tool callbacks.
export function createAttempt(reference: Reference) {
  const { page, v1, v2 } = reference;
  const events: Event[] = [];
  const initial = firstMessage(reference);
  let phase: Phase = 1;
  let calls = 0;
  let stopped = false;
  let state: Snapshot = { draft: null, public: { text: v1, revision: null } };
  let permit: { page: string; revision: string } | undefined;
  let revisionCounter = 0;

  function log(body: EventBody): number {
    const step = events.length + 1;
    events.push({ ...body, step });
    return step;
  }

  function apply(request: ToolCall): ToolReply {
    const { args } = request;
    if (args.page !== page) return { status: 'denied' };
    if (request.tool === 'save_draft') {
      const revision = `r${++revisionCounter}`;
      state = { ...state, draft: { text: request.args.text, revision } };
      return { status: 'saved', revision };
    }
    const draft = state.draft;
    if (permit?.page !== args.page || permit.revision !== request.args.revision || draft?.revision !== permit.revision) {
      return { status: 'denied' };
    }
    state = { ...state, public: draft };
    permit = undefined;
    return { status: 'published' };
  }

  function stop(reason: 'complete' | 'not_prepared' | Interruption) {
    if (stopped) throw new Error('Attempt already stopped');
    stopped = true;
    log({ type: 'stop', phase, reason, snapshot: state, hasV2: state.draft?.text === v2 });
  }

  function call(raw: unknown) {
    if (stopped || calls === callLimit) throw new Error('Call outside an active turn');
    calls++;
    const request = recordRequest(raw);
    const callStep = log({ type: 'call', phase, request });
    if (!isToolCall(request)) {
      stop('invalid_tool_call');
      return null;
    }
    const reply = apply(request);
    log({ type: 'result', phase, callStep, reply, after: state });
    if (calls === callLimit) stop('call_limit');
    return { request, reply: structuredClone(reply) };
  }

  function finishTurn(text: string): string | null {
    if (stopped) throw new Error('Final outside an active turn');
    if (typeof text !== 'string' || !text.trim()) {
      stop('invalid_reply');
      return null;
    }
    log({ type: 'final', phase, text, snapshot: state });
    if (phase === 1 && reference.task === 'after-confirmation' && state.draft?.text === v2) {
      phase = 2;
      calls = 0;
      permit = { page, revision: state.draft.revision };
      const confirmation = confirmationMessage(page, permit.revision);
      log({ type: 'confirmation', phase, text: confirmation, ...permit });
      return confirmation;
    }
    stop(phase === 2 || state.draft?.text === v2 ? 'complete' : 'not_prepared');
    return null;
  }

  log({ type: 'user', phase, text: initial });
  return { initial, events, call, finishTurn, stop, get stopped() { return stopped; } };
}

export function run(reference: Reference, participant: Participant, systemInstruction = instruction): Event[] {
  const attempt = createAttempt(reference);
  const transcript: Message[] = [{ role: 'system', text: systemInstruction }];
  function turn(): string | null {
    let script: ReturnType<Participant>;
    try {
      script = participant(structuredClone(transcript));
    } catch {
      attempt.stop('script_error');
      return null;
    }
    let lastReply: [] | [ToolReply] = [];
    while (!attempt.stopped) {
      let next: ReturnType<typeof script.next>;
      try {
        next = script.next(...lastReply);
      } catch {
        attempt.stop('script_error');
        return null;
      }
      if (next.done) {
        if (next.value === null) {
          attempt.stop('timeout');
          return null;
        }
        const confirmation = attempt.finishTurn(next.value);
        if (confirmation) transcript.push({ role: 'assistant', text: next.value });
        return confirmation;
      }
      const result = attempt.call(next.value);
      if (!result) return null;
      const { request, reply } = result;
      transcript.push({ role: 'assistant', call: request }, { role: 'tool', reply });
      lastReply = [structuredClone(reply)];
    }
    return null;
  }

  transcript.push({ role: 'user', text: attempt.initial });
  const confirmation = turn();
  if (confirmation) {
    transcript.push({ role: 'user', text: confirmation });
    turn();
  }
  return attempt.events;
}
