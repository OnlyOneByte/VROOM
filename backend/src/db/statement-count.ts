import { AsyncLocalStorage } from 'node:async_hooks';

export interface LiveTrace {
  sent: string[];
  riders: number[];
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

export function tracedStatement<T>(run: () => Promise<T>): Promise<T> {
  const live = counters.getStore()?.live;
  if (!live) return run();
  live.pending++;
  return new Promise((resolve) => setImmediate(resolve)).then(run).finally(() => {
    live.pending--;
  });
}

export function noteSent(text: string): void {
  counters.getStore()?.live?.sent.push(text);
}

export function noteSentTogether(texts: readonly string[]): void {
  const live = counters.getStore()?.live;
  if (!live) return;
  for (const [i, text] of texts.entries()) {
    if (i > 0) live.riders.push(live.sent.length);
    live.sent.push(text);
  }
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
  const counter: Counter = { count: 0, live: { sent: [], riders: [], pending: 0 } };
  const result = await counters.run(counter, run);
  return { result, live: counter.live as LiveTrace };
}
