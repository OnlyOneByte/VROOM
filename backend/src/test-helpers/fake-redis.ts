import type { RedisCommands } from '../middleware/redis-limit-store';

interface Entry {
  value: string;
  expiresAt: number | null;
}

export class FakeRedis implements RedisCommands {
  readonly commands: string[] = [];
  failure: Error | null = null;
  hang = false;
  private readonly entries = new Map<string, Entry>();

  private readonly handlers: Record<string, (key: string, args: string[]) => unknown> = {
    INCR: (key) => {
      const entry = this.live(key);
      const count = Number(entry?.value ?? 0) + 1;
      this.entries.set(key, { value: String(count), expiresAt: entry?.expiresAt ?? null });
      return count;
    },
    PEXPIRE: (key, args) => {
      const entry = this.live(key);
      if (!entry || (args[2] === 'NX' && entry.expiresAt !== null)) return 0;
      entry.expiresAt = Date.now() + Number(args[1]);
      return 1;
    },
    PTTL: (key) => {
      const entry = this.live(key);
      if (!entry) return -2;
      return entry.expiresAt === null ? -1 : entry.expiresAt - Date.now();
    },
    GET: (key) => this.live(key)?.value ?? null,
    SET: (key, args) => {
      const expiresAt = args[2] === 'PX' ? Date.now() + Number(args[3]) : null;
      this.entries.set(key, { value: args[1] ?? '', expiresAt });
      return 'OK';
    },
  };

  async send(command: string, args: string[]): Promise<unknown> {
    this.commands.push(command);
    if (this.hang) return new Promise(() => undefined);
    if (this.failure) throw this.failure;
    const handler = this.handlers[command];
    if (!handler) throw new Error(`FakeRedis does not support ${command}`);
    return handler(args[0] ?? '', args);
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
