export function wholeNumberSetting(
  name: string,
  raw: string | undefined,
  fallback: number,
  [min, max]: [number, number]
): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be a whole number from ${min} to ${max}`);
  }
  return value;
}

export const DEFAULT_DATABASE_POOL_SIZE = 1;

export function parseDatabasePoolSize(raw: string | undefined): number {
  return wholeNumberSetting('DATABASE_POOL_SIZE', raw, DEFAULT_DATABASE_POOL_SIZE, [1, 64]);
}
