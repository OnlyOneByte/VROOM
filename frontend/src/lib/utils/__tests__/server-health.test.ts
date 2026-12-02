import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
	jobState,
	jobSummary,
	providerGroups,
	providerSummary,
	uptimeLabel
} from '#lib/utils/server-health.ts';

const NOW = new Date('2026-12-02T12:00:00Z');

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

const job = (extra: Partial<Parameters<typeof jobState>[0]> = {}) => ({
	name: 'reminders',
	running: true,
	lastRunAt: null,
	lastOk: null,
	...extra
});

describe('server health wording', () => {
	test('a job is ok, failed, waiting for its first run, or off', () => {
		const fiveMinutesAgo = new Date(NOW.getTime() - 5 * 60_000).toISOString();
		expect(jobSummary(job({ lastRunAt: fiveMinutesAgo, lastOk: true }))).toBe('Last ran 5m ago');
		expect(jobSummary(job({ lastRunAt: fiveMinutesAgo, lastOk: false }))).toBe(
			'Failed 5m ago. Check the server log.'
		);
		expect(jobSummary(job())).toBe('On, not run since the server started');
		expect(jobSummary(job({ running: false }))).toBe('Off on this server');
		expect(jobState(job({ running: false, lastOk: true }))).toBe('ok');
	});

	test('uptime reads in the largest units that matter', () => {
		expect(uptimeLabel(59)).toBe('0 min');
		expect(uptimeLabel(3 * 3600 + 120)).toBe('3 h 2 min');
		expect(uptimeLabel(2 * 86_400 + 5 * 3600)).toBe('2 d 5 h');
	});

	test('providers group by kind and name; turned off is not trouble, the rest needs attention', () => {
		const groups = providerGroups([
			{ domain: 'storage', type: 'gdrive', label: 'Google Drive', status: 'active', n: 3 },
			{ domain: 'storage', type: 'gdrive', label: 'Google Drive', status: 'needs_reauth', n: 1 },
			{ domain: 'storage', type: 'gdrive', label: 'Google Drive', status: 'error', n: 1 },
			{ domain: 'storage', type: 'gdrive', label: 'Google Drive', status: 'disabled', n: 2 },
			{ domain: 'llm', type: 'openai', label: 'OpenAI', status: 'active', n: 2 },
			{ domain: 'vlm', type: 'gemini', label: 'Gemini', status: 'active', n: 1 },
			{ domain: 'new_kind', type: 'x', label: 'X', status: 'active', n: 1 }
		]);
		expect(groups).toEqual([
			{ label: 'Storage · Google Drive', working: 3, off: 2, attention: 2 },
			{ label: 'AI assistant · OpenAI', working: 2, off: 0, attention: 0 },
			{ label: 'AI receipt reading · Gemini', working: 1, off: 0, attention: 0 },
			{ label: 'New kind · X', working: 1, off: 0, attention: 0 }
		]);
		expect(providerSummary(groups[0]!)).toBe('3 working · 2 turned off');
		expect(providerSummary(groups[1]!)).toBe('2 working');
	});
});
