import { references, type Event, type Reference } from './contract.js';

// Rehearse the four-slot grid on the debug pair, not on the held-out material.
const tasks = {
  'debug-1-draft': references.draft,
  'debug-1-confirmed': references.confirmed,
  'debug-2-draft': references.draft,
  'debug-2-confirmed': references.confirmed,
} as const satisfies Record<string, Reference>;

type Task = keyof typeof tasks;
export interface Slot {
  task: Task;
  repeat: number;
  variant: 'A' | 'B';
}
const ab = ['A', 'B'] as const;
const ba = ['B', 'A'] as const;
export const offlinePlan: readonly Slot[] = [1, 2, 3].flatMap(repeat =>
  (Object.keys(tasks) as Task[]).flatMap((task, index) =>
    ((repeat + index) % 2 === 1 ? ab : ba).map(variant => ({ task, repeat, variant }))));

export function offlineReference({ task }: Slot): Reference {
  return tasks[task];
}

export interface ObservedCall {
  request: number;
  phase: 1 | 2;
  name: string;
}

type AttemptRecord = { requests: number; events: Event[]; responses: ObservedCall[] };
export type OfflineRow = Slot & (
  (AttemptRecord & { status: 'completed' })
  | (AttemptRecord & { status: 'error'; failure: 'quota_exhausted' })
  | (AttemptRecord & { status: 'invalid_response'; failure: 'invalid_tool_call' | 'tool_batch' })
  | { status: 'not_started'; requests: 0 }
);
export interface OfflineSeries {
  version: 3;
  mode: 'offline-pi';
  slots: OfflineRow[];
}
