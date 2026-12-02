import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { jobState, jobSummary, providerGroups, uptimeLabel } from '#lib/utils/server-health.ts';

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

	test('providers group by kind and type, splitting working from needing attention', () => {
		expect(
			providerGroups([
				{ domain: 'storage', type: 'google-drive', status: 'active', n: 3 },
				{ domain: 'storage', type: 'google-drive', status: 'needs_reauth', n: 1 },
				{ domain: 'storage', type: 'google-drive', status: 'error', n: 1 },
				{ domain: 'ai', type: 'openai', status: 'active', n: 2 },
				{ domain: 'calendar_x', type: 'web_dav', status: 'active', n: 1 }
			])
		).toEqual([
			{ label: 'Storage · Google drive', working: 3, attention: 2 },
			{ label: 'AI · Openai', working: 2, attention: 0 },
			{ label: 'Calendar x · Web dav', working: 1, attention: 0 }
		]);
	});
});
