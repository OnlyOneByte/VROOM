import { describe, expect, test } from 'bun:test';

const SERVICE_SRC = await Bun.file(`${import.meta.dir}/../split-service.ts`).text();
const VALUE_IMPORTS = [...SERVICE_SRC.matchAll(/^import (?!type )[^;]*? from '([^']+)'/gms)].map(
  (match) => match[1]
);
const DATA_ACCESS_MODULE = /^(drizzle-orm|\.\.\/\.\.\/db\/)/;

describe('split service layering', () => {
  test('split-service.ts imports no data-access module', () => {
    expect(VALUE_IMPORTS.length).toBeGreaterThan(0);
    expect(VALUE_IMPORTS.filter((path) => DATA_ACCESS_MODULE.test(path))).toEqual([]);
  });

  test('split-service.ts issues no Drizzle query', () => {
    expect(SERVICE_SRC).not.toMatch(/\b(tx|db)\s*\.\s*(insert|update|delete|select)\(|rawAll|sql`/);
  });
});
