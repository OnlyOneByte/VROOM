import { AsyncLocalStorage } from 'node:async_hooks';

type Counter = { count: number; sent?: string[] };

const counters = new AsyncLocalStorage<Counter>();

export function noteStatement(): void {
  const counter = counters.getStore();
  if (counter) counter.count++;
}

export function noteSent(text: string): void {
  counters.getStore()?.sent?.push(text);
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
): Promise<{ result: T; statements: number; sent: string[] }> {
  const counter = { count: 0, sent: [] as string[] };
  const result = await counters.run(counter, run);
  return { result, statements: counter.count, sent: counter.sent };
}
