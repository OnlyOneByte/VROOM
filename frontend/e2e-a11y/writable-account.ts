import { test as base, type APIRequestContext } from '@playwright/test';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import type { BackendExpenseResponse, InsurancePolicy, Vehicle } from '#lib/types/index.ts';
import { API } from './demo-garage';

const BACKEND_DIR = fileURLToPath(new URL('../../backend/', import.meta.url));
const SESSION_COOKIE = 'auth_session';
const MEMBER_ROLE_ID = 'builtin_member';
const SESSION_SECONDS = 30 * 24 * 60 * 60;

function backendDatabase(): string {
	const configured =
		process.env['A11Y_DATABASE'] ?? process.env['DATABASE_URL'] ?? './data/vroom.db';
	if (/^postgres(ql)?:\/\//.test(configured)) {
		throw new Error(
			'The writable smoke tests need the SQLite backend: set A11Y_DATABASE to its file'
		);
	}
	return resolve(BACKEND_DIR, configured);
}

function openBackendDatabase(): DatabaseSync {
	const db = new DatabaseSync(backendDatabase());
	db.exec('PRAGMA busy_timeout = 10000');
	db.exec('PRAGMA foreign_keys = ON');
	return db;
}

const storedSessionId = (token: string) => `h1:${createHash('sha256').update(token).digest('hex')}`;

interface Identity {
	tag: string;
	userId: string;
	email: string;
	token: string;
}

export function createSmokeAccount(): Identity {
	const tag = randomUUID().slice(0, 8);
	const identity = {
		tag,
		userId: `smoke-${tag}`,
		email: `smoke-${tag}@example.com`,
		token: randomBytes(20).toString('hex')
	};
	const now = Math.floor(Date.now() / 1000);
	const db = openBackendDatabase();
	try {
		db.exec('BEGIN IMMEDIATE');
		db.prepare(
			'insert into users (id, email, display_name, created_at, updated_at) values (?, ?, ?, ?, ?)'
		).run(identity.userId, identity.email, `Smoke ${tag}`, now, now);
		db.prepare(
			'insert into role_assignments (id, user_id, role_id, scope_id, created_at) values (?, ?, ?, null, ?)'
		).run(`smoke-role-${tag}`, identity.userId, MEMBER_ROLE_ID, now);
		db.prepare(
			'insert into sessions (id, user_id, expires_at, created_at) values (?, ?, ?, ?)'
		).run(storedSessionId(identity.token), identity.userId, now + SESSION_SECONDS, now);
		db.exec('COMMIT');
	} catch (error) {
		db.exec('ROLLBACK');
		throw error;
	} finally {
		db.close();
	}
	return identity;
}

export function endSmokeSessions(userId: string): void {
	const db = openBackendDatabase();
	try {
		db.prepare('delete from sessions where user_id = ?').run(userId);
	} finally {
		db.close();
	}
}

export class ServerTruth {
	constructor(private readonly request: APIRequestContext) {}

	private async answer<T>(method: string, path: string, data?: unknown): Promise<T> {
		const response = await this.request.fetch(`${API}/api/v1${path}`, {
			method,
			...(data === undefined ? {} : { data })
		});
		if (!response.ok()) {
			throw new Error(`${method} ${path} answered ${response.status()}: ${await response.text()}`);
		}
		return ((await response.json()) as { data: T }).data;
	}

	createVehicle(nickname: string): Promise<Vehicle> {
		return this.answer('POST', '/vehicles', {
			make: 'Toyota',
			model: 'Corolla',
			year: 2021,
			nickname
		});
	}

	createExpense(vehicleId: string, description: string, expenseAmount: number) {
		return this.answer<BackendExpenseResponse>('POST', '/expenses', {
			vehicleId,
			category: 'maintenance',
			expenseAmount,
			date: new Date().toISOString(),
			description
		});
	}

	deleteExpense(id: string): Promise<unknown> {
		return this.answer('DELETE', `/expenses/${id}`);
	}

	expense(id: string): Promise<BackendExpenseResponse> {
		return this.answer('GET', `/expenses/${id}`);
	}

	expenses(): Promise<BackendExpenseResponse[]> {
		return this.answer('GET', '/expenses?limit=100');
	}

	vehicles(): Promise<Vehicle[]> {
		return this.answer('GET', '/vehicles');
	}

	policies(): Promise<InsurancePolicy[]> {
		return this.answer('GET', '/insurance');
	}

	async backupZip(): Promise<Buffer> {
		const response = await this.request.get(`${API}/api/v1/sync/backups/download`);
		if (!response.ok()) throw new Error(`The backup download answered ${response.status()}`);
		if (!response.headers()['content-type']?.startsWith('application/zip')) {
			throw new Error(`The backup download sent ${response.headers()['content-type']}`);
		}
		return response.body();
	}
}

export interface SmokeAccount extends Identity {
	server: ServerTruth;
}

export const test = base.extend<{ account: SmokeAccount }>({
	account: async ({ context, playwright, baseURL }, use) => {
		const identity = createSmokeAccount();
		await context.addCookies([
			{
				name: SESSION_COOKIE,
				value: identity.token,
				domain: new URL(API).hostname,
				path: '/',
				httpOnly: true,
				secure: false,
				sameSite: 'Lax'
			}
		]);
		const request = await playwright.request.newContext({
			extraHTTPHeaders: {
				Cookie: `${SESSION_COOKIE}=${identity.token}`,
				...(baseURL ? { Origin: new URL(baseURL).origin } : {})
			}
		});
		await use({ ...identity, server: new ServerTruth(request) });
		await request.dispose();
		endSmokeSessions(identity.userId);
	}
});

export { expect } from '@playwright/test';
