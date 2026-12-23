import { afterAll, beforeAll } from 'bun:test';

export function restoreProcessTimeZone(timeZone: string | undefined): void {
  if (timeZone === undefined) delete process.env.TZ;
  else process.env.TZ = timeZone;
}

export function pinProcessTimeZone(timeZone: string): void {
  let processZone: string | undefined;
  beforeAll(() => {
    processZone = process.env.TZ;
    process.env.TZ = timeZone;
  });
  afterAll(() => restoreProcessTimeZone(processZone));
}
