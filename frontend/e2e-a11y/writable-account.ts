import { test as base, type APIRequestContext } from '@playwright/test';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import type {
	AccountSyncStatus,
	ApiDataEnvelope,
	BackendExpenseResponse,
	InsurancePolicy,
	Vehicle
} from '#lib/types/index.ts';
import { API } from './demo-garage';

const BACKEND_DIR = fileURLToPath(new URL('../../backend/', import.meta.url));
const SESSION_COOKIE = 'auth_session';
const MEMBER_ROLE_ID = 'builtin_member';
const SESSION_SECONDS = 30 * 24 * 60 * 60;
const DISPOSABLE_FLAG = 'E2E_DISPOSABLE_DB';

type Env = Partial<Record<string, string>>;

interface CatalogueModel {
	make: string;
	model: string;
	year: number;
	catalogModelId: string;
}

const HOW_TO_RUN =
	`Start the backend with DATABASE_URL set to a new SQLite file under ${tmpdir()}, then run ` +
	`Playwright with ${DISPOSABLE_FLAG}=1 and the same DATABASE_URL.`;

function refuse(reason: string): never {
	throw new Error(
		`The writable smoke tests add and delete accounts in the backend's database, so they run ` +
			`only against a throwaway one. ${reason} ${HOW_TO_RUN}`
	);
}

const isInside = (dir: string, file: string) => {
	const path = relative(dir, file);
	return path !== '' && !path.startsWith('..') && !isAbsolute(path);
};

export function disposableDatabase(env: Env): string {
	if (env[DISPOSABLE_FLAG] !== '1') refuse(`${DISPOSABLE_FLAG}=1 is not set.`);
	const configured = env['DATABASE_URL'];
	if (!configured) refuse('DATABASE_URL is not set, so it would be the default ./data/vroom.db.');
	if (/^postgres(ql)?:\/\//.test(configured)) refuse('DATABASE_URL is Postgres, not SQLite.');
	const temps = [tmpdir(), env['RUNNER_TEMP']]
		.filter((dir): dir is string => !!dir && existsSync(dir))
		.map(dir => realpathSync(dir));
	const file = resolve(BACKEND_DIR, configured);
	if (!temps.some(dir => isInside(dir, file))) {
		refuse(`DATABASE_URL resolves to ${file}, which is not inside a temp directory.`);
	}
	if (!existsSync(file)) refuse(`${file} does not exist yet: start the backend on it first.`);
	const real = realpathSync(file);
	if (!temps.some(dir => isInside(dir, real))) {
		refuse(`${file} links to ${real}, which is not inside a temp directory.`);
	}
	return real;
}

function openDatabase(file: string): DatabaseSync {
	const db = new DatabaseSync(file);
	db.exec('PRAGMA busy_timeout = 10000');
	db.exec('PRAGMA foreign_keys = ON');
	return db;
}

const storedSessionId = (token: string) => `h1:${createHash('sha256').update(token).digest('hex')}`;

export interface Identity {
	tag: string;
	userId: string;
	email: string;
	token: string;
}

function newIdentity(): Identity {
	const tag = randomUUID().slice(0, 8);
	return {
		tag,
		userId: `smoke-${tag}`,
		email: `smoke-${tag}@example.com`,
		token: randomBytes(20).toString('hex')
	};
}

function insertAccount(file: string, identity: Identity): void {
	const now = Math.floor(Date.now() / 1000);
	const db = openDatabase(file);
	try {
		db.exec('BEGIN IMMEDIATE');
		try {
			db.prepare(
				'insert into users (id, email, display_name, created_at, updated_at) values (?, ?, ?, ?, ?)'
			).run(identity.userId, identity.email, `Smoke ${identity.tag}`, now, now);
			db.prepare(
				'insert into role_assignments (id, user_id, role_id, scope_id, created_at) values (?, ?, ?, null, ?)'
			).run(`smoke-role-${identity.tag}`, identity.userId, MEMBER_ROLE_ID, now);
			db.prepare(
				'insert into sessions (id, user_id, expires_at, created_at) values (?, ?, ?, ?)'
			).run(storedSessionId(identity.token), identity.userId, now + SESSION_SECONDS, now);
			db.exec('COMMIT');
		} catch (error) {
			db.exec('ROLLBACK');
			throw error;
		}
	} finally {
		db.close();
	}
}

function deleteAccount(file: string, userId: string): void {
	const db = openDatabase(file);
	try {
		db.prepare('delete from users where id = ?').run(userId);
	} finally {
		db.close();
	}
}

export async function withSmokeAccount(
	file: string,
	run: (identity: Identity) => Promise<void>
): Promise<void> {
	const identity = newIdentity();
	try {
		insertAccount(file, identity);
		await run(identity);
	} finally {
		deleteAccount(file, identity.userId);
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
		return ((await response.json()) as ApiDataEnvelope<T>).data;
	}

	createVehicle(nickname: string, model: Partial<CatalogueModel> = {}): Promise<Vehicle> {
		return this.answer('POST', '/vehicles', {
			make: 'Toyota',
			model: 'Corolla',
			year: 2021,
			...model,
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

	syncStatus(): Promise<AccountSyncStatus> {
		return this.answer('GET', '/sync/status');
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
		const file = disposableDatabase(process.env);
		await withSmokeAccount(file, async identity => {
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
			try {
				await use({ ...identity, server: new ServerTruth(request) });
			} finally {
				await request.dispose();
			}
		});
	}
});

export { expect } from '@playwright/test';
