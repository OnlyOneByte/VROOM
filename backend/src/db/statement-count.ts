import { AsyncLocalStorage } from 'node:async_hooks';

export interface LiveTrace {
  sent: string[];
  pending: number;
}

type Counter = { count: number; live?: LiveTrace };

const counters = new AsyncLocalStorage<Counter>();

export function noteStatement(): void {
  const counter = counters.getStore();
  if (counter) counter.count++;
}

export function currentTrace(): LiveTrace | undefined {
  return counters.getStore()?.live;
}

export async function yieldWhileTracing(): Promise<void> {
  if (counters.getStore()?.live) await new Promise((resolve) => setImmediate(resolve));
}

export function noteSent(text: string, result?: Promise<unknown>): void {
  const live = counters.getStore()?.live;
  if (!live) return;
  live.sent.push(text);
  if (!result) return;
  live.pending++;
  const done = () => {
    live.pending--;
  };
  result.then(done, done);
}

export async function countStatements<T>(
  run: () => Promise<T>
): Promise<{ result: T; statements: number }> {
  const counter = { count: 0 };
  const result = await counters.run(counter, run);
  return { result, statements: counter.count };
}

export async function traceStatements<T>(
  run: () => Promise<T>
): Promise<{ result: T; live: LiveTrace }> {
  const counter: Counter = { count: 0, live: { sent: [], pending: 0 } };
  const result = await counters.run(counter, run);
  return { result, live: counter.live as LiveTrace };
}
