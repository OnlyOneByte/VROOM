import { expect, test } from '@playwright/test';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { disposableDatabase, withSmokeAccount } from './writable-account';

const MIGRATIONS = fileURLToPath(new URL('../../backend/drizzle/', import.meta.url));

function migratedDatabase(file: string) {
	const db = new DatabaseSync(file);
	try {
		for (const migration of readdirSync(MIGRATIONS)
			.filter(name => name.endsWith('.sql'))
			.sort()) {
			db.exec(readFileSync(join(MIGRATIONS, migration), 'utf8'));
		}
	} finally {
		db.close();
	}
}

function countRows(file: string, sql: string, id: string): number {
	const db = new DatabaseSync(file);
	try {
		const row = db.prepare(sql).get(id) as { n: number } | undefined;
		return row?.n ?? 0;
	} finally {
		db.close();
	}
}

test.describe('The writable smoke fixture writes only to a throwaway database', () => {
	let dir = '';
	let file = '';

	test.beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), 'vroom-smoke-guard-'));
		file = join(dir, 'smoke.db');
		migratedDatabase(file);
	});

	test.afterAll(() => rmSync(dir, { recursive: true, force: true }));

	test('the default config is refused before any file is opened', () => {
		expect(() => disposableDatabase({})).toThrow(/E2E_DISPOSABLE_DB=1/);
	});

	test('a temp file without E2E_DISPOSABLE_DB=1 is refused', () => {
		expect(() => disposableDatabase({ DATABASE_URL: file })).toThrow(/E2E_DISPOSABLE_DB=1/);
		expect(() => disposableDatabase({ DATABASE_URL: file, E2E_DISPOSABLE_DB: 'true' })).toThrow(
			/E2E_DISPOSABLE_DB=1/
		);
	});

	test('the flag alone is refused: DATABASE_URL must name the file', () => {
		expect(() => disposableDatabase({ E2E_DISPOSABLE_DB: '1' })).toThrow(/DATABASE_URL/);
	});

	test("the backend's ordinary database is refused", () => {
		expect(() =>
			disposableDatabase({ E2E_DISPOSABLE_DB: '1', DATABASE_URL: './data/vroom.db' })
		).toThrow(/temp directory/);
		expect(() =>
			disposableDatabase({ E2E_DISPOSABLE_DB: '1', DATABASE_URL: join(dir, '..', '..', 'x.db') })
		).toThrow(/temp directory/);
	});

	test('Postgres is refused', () => {
		expect(() =>
			disposableDatabase({ E2E_DISPOSABLE_DB: '1', DATABASE_URL: 'postgres://localhost/vroom' })
		).toThrow(/SQLite/);
	});

	test('a temp path the backend has not created yet is refused', () => {
		expect(() =>
			disposableDatabase({ E2E_DISPOSABLE_DB: '1', DATABASE_URL: join(dir, 'missing.db') })
		).toThrow(/does not exist/);
	});

	test('an existing SQLite file under the temp directory is accepted', () => {
		expect(disposableDatabase({ E2E_DISPOSABLE_DB: '1', DATABASE_URL: file })).toBe(
			realpathSync(file)
		);
	});

	test('the account, its role and its session are deleted even when the test fails', async () => {
		let userId = '';
		await expect(
			withSmokeAccount(file, async identity => {
				userId = identity.userId;
				expect(countRows(file, 'select count(*) as n from users where id = ?', userId)).toBe(1);
				throw new Error('the test body failed');
			})
		).rejects.toThrow('the test body failed');

		expect(userId).not.toBe('');
		expect(countRows(file, 'select count(*) as n from users where id = ?', userId)).toBe(0);
		expect(
			countRows(file, 'select count(*) as n from role_assignments where user_id = ?', userId)
		).toBe(0);
		expect(countRows(file, 'select count(*) as n from sessions where user_id = ?', userId)).toBe(0);
	});

	test('an account whose setup fails leaves nothing behind', async () => {
		const db = new DatabaseSync(file);
		db.exec(
			"create trigger refuse_smoke_session before insert on sessions begin select raise(abort, 'no sessions'); end"
		);
		db.close();
		try {
			let ran = false;
			await expect(
				withSmokeAccount(file, async () => {
					ran = true;
				})
			).rejects.toThrow('no sessions');
			expect(ran).toBe(false);
			expect(
				countRows(file, "select count(*) as n from users where id like ? || '%'", 'smoke-')
			).toBe(0);
		} finally {
			const cleanup = new DatabaseSync(file);
			cleanup.exec('drop trigger refuse_smoke_session');
			cleanup.close();
		}
	});
});
