import { describe, expect, test } from 'bun:test';
import { DATABASE_PROVIDERS } from '../../../api/providers/domains/database/registry';
import { classifyDbError, DIALECT_SQL, UPKEEP_QUERIES } from '../index';
import { DATABASES, databaseTarget, dialectFromUrl } from '../registry';

const USE =
  'Use a SQLite file path (or sqlite:<path>), or postgres://user:password@host:5432/database.';

describe('the database registry', () => {
  test.each([
    ['mysql://db/cars', `DATABASE_URL uses the unsupported scheme "mysql:". ${USE}`],
    ['postgres:db/cars', `DATABASE_URL starts with "postgres:" but not "postgres://". ${USE}`],
    ['postgresql:db', `DATABASE_URL starts with "postgresql:" but not "postgresql://". ${USE}`],
  ])('refuses %s with the same message as before', (url, message) => {
    expect(() => databaseTarget(url)).toThrow(message);
  });

  test.each([
    ['./data/vroom.db', 'sqlite'],
    ['sqlite:./data/vroom.db', 'sqlite'],
    ['postgres://u:p@db/cars', 'pg'],
    ['POSTGRESQL://db/cars', 'pg'],
    ['mysql://db/cars', 'sqlite'],
    ['', 'sqlite'],
  ])('picks the dialect of %s the same way startup reads its target', (url, dialect) => {
    expect(dialectFromUrl(url)).toBe(dialect as 'sqlite' | 'pg');
  });

  test('every dialect table derives from the registry entries', () => {
    expect(Object.keys(DIALECT_SQL)).toEqual(Object.keys(DATABASES));
    expect(DIALECT_SQL.pg).toBe(DATABASES.pg.sql);
    expect(UPKEEP_QUERIES).toBe(DATABASES.sqlite.upkeep);
    for (const database of Object.values(DATABASES)) {
      for (const [code, kind] of Object.entries(database.errorCodes)) {
        expect(classifyDbError(Object.assign(new Error('x'), { code }))).toBe(kind);
      }
    }
  });

  test('each registry entry is offered as a hidden server provider wrapping it', () => {
    expect(Object.keys(DATABASE_PROVIDERS)).toEqual(Object.keys(DATABASES));
    for (const [name, provider] of Object.entries(DATABASE_PROVIDERS)) {
      expect(provider.availability()).toBe('hidden');
      expect(provider.create({})).toBe(DATABASES[name as keyof typeof DATABASES]);
    }
  });
});
