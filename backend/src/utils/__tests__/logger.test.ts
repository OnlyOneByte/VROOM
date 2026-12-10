import { describe, expect, test } from 'bun:test';
import { logger } from '../logger';

type LogMethod = 'error' | 'warn' | 'info';

function captureLine(method: LogMethod, emit: () => void): string {
  const sinkName = method === 'error' ? 'error' : method === 'warn' ? 'warn' : 'info';
  const original = console[sinkName];
  const lines: string[] = [];
  console[sinkName] = (line: unknown) => {
    lines.push(String(line));
  };
  try {
    emit();
  } finally {
    console[sinkName] = original;
  }
  expect(lines).toHaveLength(1);
  return lines[0];
}

function parseContext(line: string): Record<string, unknown> {
  const start = line.indexOf('{');
  expect(start, `no JSON context in log line: ${line}`).toBeGreaterThan(-1);
  return JSON.parse(line.slice(start)) as Record<string, unknown>;
}

interface LoggedError {
  name: string;
  message: string;
  stack?: string;
  cause?: unknown;
}

describe('logger context serialization', () => {
  test('a top-level Error keeps its name, message and stack', () => {
    const line = captureLine('error', () =>
      logger.error('Server error', { error: new Error('boom') })
    );

    expect(line).toContain('boom');
    const error = parseContext(line).error as LoggedError;
    expect(error.name).toBe('Error');
    expect(error.message).toBe('boom');
    expect(error.stack).toContain('boom');
    expect(error.stack).toContain('logger.test.ts');
  });

  test('an Error nested anywhere in the context is serialized too', () => {
    const line = captureLine('warn', () =>
      logger.warn('Provider sync failed', {
        provider: { id: 'p-1', failure: new TypeError('not a function') },
        attempts: [{ error: new RangeError('out of range') }],
      })
    );

    const context = parseContext(line);
    const provider = context.provider as { id: string; failure: LoggedError };
    expect(provider.id).toBe('p-1');
    expect(provider.failure.name).toBe('TypeError');
    expect(provider.failure.message).toBe('not a function');
    const attempts = context.attempts as { error: LoggedError }[];
    expect(attempts[0].error.message).toBe('out of range');
  });

  test('the cause chain travels with the error', () => {
    const line = captureLine('error', () =>
      logger.error('Backup failed', {
        error: new Error('upload failed', { cause: new Error('ECONNRESET') }),
      })
    );

    const error = parseContext(line).error as LoggedError;
    expect(error.message).toBe('upload failed');
    expect((error.cause as LoggedError).message).toBe('ECONNRESET');
  });

  test('a looping cause chain terminates instead of exhausting the stack', () => {
    const outer = new Error('outer');
    const inner = new Error('inner', { cause: outer });
    (outer as { cause?: unknown }).cause = inner;

    const line = captureLine('error', () => logger.error('Server error', { error: outer }));

    expect(line).toContain('outer');
    expect(line).toContain('inner');
    expect(line).toContain('cause chain truncated');
  });

  test('a context JSON cannot represent degrades to a marker, not a throw', () => {
    const cyclic: Record<string, unknown> = { userId: 'u-1' };
    cyclic.self = cyclic;

    const line = captureLine('error', () => logger.error('Server error', cyclic));

    expect(line).toContain('[log context could not be serialized]');
  });

  test('plain context values keep their existing rendering', () => {
    const line = captureLine('info', () =>
      logger.info('Request complete', {
        userId: 'u-1',
        duration: 12,
        ok: true,
        at: new Date('2026-01-15T00:00:00.000Z'),
        big: 9007199254740993n,
      })
    );

    const context = parseContext(line);
    expect(context.userId).toBe('u-1');
    expect(context.duration).toBe(12);
    expect(context.ok).toBe(true);
    expect(context.at).toBe('2026-01-15T00:00:00.000Z');
    expect(context.big).toBe('9007199254740993');
  });

  test('coordinates are never written, at any depth', () => {
    const line = captureLine('warn', () =>
      logger.warn('Save failed', {
        lat: 51.5,
        body: { latE6: 51_500_000, lngE6: -120_000, note: 'kept' },
        trip: [{ startLatE6: 1, endLngE6: 2 }],
      })
    );

    expect(line).not.toMatch(/51\.5|51500000|-120000/);
    const context = parseContext(line) as {
      lat: unknown;
      body: Record<string, unknown>;
      trip: Record<string, unknown>[];
    };
    expect(context.lat).toBe('[redacted]');
    expect(context.body).toEqual({ latE6: '[redacted]', lngE6: '[redacted]', note: 'kept' });
    expect(context.trip[0]).toEqual({ startLatE6: '[redacted]', endLngE6: '[redacted]' });
  });

  test('values bound to a failed query are never written', () => {
    const failed = new Error(
      'Failed query: update expenses set lat_e6 = $1 where id = $2\nparams: 47606213,"a \\" b"'
    );
    const line = captureLine('error', () => logger.error('Request failed', { error: failed }));
    expect(line).not.toMatch(/47606213|a \\" b/);
    expect(line).toContain('params: [redacted]');
    expect(line).toContain('update expenses set lat_e6');
    expect(line).toContain('logger.test.ts');
  });

  test('a multi-line value bound before a point does not end the redaction', () => {
    const query = 'update expenses set description = $1, lat_e6 = $2';
    const values = ['Oil change\nat the dealer', 47_606_213];
    const failed = Object.assign(new Error(`Failed query: ${query}\nparams: ${values}`), {
      query,
      params: values,
    });
    const raw = new Error(`Failed query: ${query}\nparams: ${values}`);
    const line = captureLine('error', () => logger.error('Request failed', { error: failed }));
    const plain = captureLine('error', () => logger.error(`Request failed: ${raw.message}`));
    for (const written of [line, plain]) {
      expect(written).not.toMatch(/47606213|dealer/);
      expect(written).toContain('update expenses set description');
    }
    expect(line).toContain('logger.test.ts');
  });

  test('a context-free call logs just the message', () => {
    const line = captureLine('info', () => logger.info('Sync worker started'));
    expect(line).toEndWith('Sync worker started');
  });
});
