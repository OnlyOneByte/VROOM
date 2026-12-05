import { HIT_SCRIPT, HIT_SCRIPT_SHA, type RedisCommands } from '../middleware/redis-limit-store';

interface Entry {
  value: string;
  expiresAt: number | null;
}

export class FakeRedis implements RedisCommands {
  readonly commands: string[] = [];
  failure: Error | null = null;
  hang = false;
  private readonly entries = new Map<string, Entry>();

  private scriptLoaded = false;

  private readonly handlers: Record<string, (args: string[]) => unknown> = {
    EVAL: ([script, , key = '', windowMs = '']) => {
      if (script !== HIT_SCRIPT) throw new Error('FakeRedis only runs the hit script');
      this.scriptLoaded = true;
      return this.runHit(key, windowMs);
    },
    EVALSHA: ([sha, , key = '', windowMs = '']) => {
      if (!this.scriptLoaded || sha !== HIT_SCRIPT_SHA) {
        throw new Error('NOSCRIPT No matching script. Please use EVAL.');
      }
      return this.runHit(key, windowMs);
    },
    GET: ([key = '']) => this.live(key)?.value ?? null,
    SET: ([key = '', value = '', mode, ttlMs]) => {
      const expiresAt = mode === 'PX' ? Date.now() + Number(ttlMs) : null;
      this.entries.set(key, { value, expiresAt });
      return 'OK';
    },
  };

  async send(command: string, args: string[]): Promise<unknown> {
    this.commands.push(command);
    if (this.hang) return new Promise(() => undefined);
    if (this.failure) throw this.failure;
    const handler = this.handlers[command];
    if (!handler) throw new Error(`FakeRedis does not support ${command}`);
    return handler(args);
  }

  keys(): string[] {
    return [...this.entries.keys()];
  }

  flushScripts(): void {
    this.scriptLoaded = false;
  }

  private runHit(key: string, windowMs: string): [number, number] {
    const entry = this.live(key);
    const count = Number(entry?.value ?? 0) + 1;
    const expiresAt = entry?.expiresAt ?? Date.now() + Number(windowMs);
    this.entries.set(key, { value: String(count), expiresAt });
    return [count, expiresAt - Date.now()];
  }

  private live(key: string): Entry | undefined {
    const entry = this.entries.get(key);
    if (entry && entry.expiresAt !== null && entry.expiresAt <= Date.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return entry;
  }
}
