import type { ServerHealth } from '#lib/services/admin-api.ts';
import { formatCompactRelativeTime } from '#lib/utils/formatters.ts';

type Job = ServerHealth['jobs'][number];
type ProviderRow = ServerHealth['providers'][number];

export const JOB_LABELS: Record<string, { name: string; what: string }> = {
	reminders: { name: 'Reminders', what: 'Sends due reminders and adds recurring expenses' },
	session_cleanup: { name: 'Session cleanup', what: 'Removes expired sign-ins and old activity' },
	photo_sync: { name: 'Photo sync', what: 'Copies photos to connected storage' },
	community_stats: { name: 'Community stats', what: 'Refreshes the anonymous cost comparisons' },
	community_collector: {
		name: 'Community collector',
		what: 'Shares the published comparisons and fetches the figures from other servers'
	}
};

const DOMAIN_LABELS: Record<string, string> = {
	storage: 'Storage',
	llm: 'AI assistant',
	vlm: 'AI receipt reading'
};

export type JobState = 'ok' | 'failed' | 'waiting' | 'off';

export function jobState(job: Job): JobState {
	if (job.lastOk === false) return 'failed';
	if (job.lastOk === true) return 'ok';
	return job.running ? 'waiting' : 'off';
}

export function jobSummary(job: Job): string {
	const state = jobState(job);
	if (state === 'off') return 'Off on this server';
	if (state === 'waiting') return 'On, not run since the server started';
	const when = formatCompactRelativeTime(
		job.lastRunAt ? new Date(job.lastRunAt) : null
	).toLowerCase();
	return state === 'ok' ? `Last ran ${when}` : `Failed ${when}. Check the server log.`;
}

export function uptimeLabel(seconds: number): string {
	const days = Math.floor(seconds / 86_400);
	const hours = Math.floor((seconds % 86_400) / 3600);
	const minutes = Math.floor((seconds % 3600) / 60);
	if (days > 0) return `${days} d ${hours} h`;
	if (hours > 0) return `${hours} h ${minutes} min`;
	return `${minutes} min`;
}

function readable(text: string): string {
	const spaced = text.replace(/[-_]+/g, ' ').trim();
	return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

export interface ProviderGroup {
	label: string;
	working: number;
	off: number;
	attention: number;
}

export function providerGroups(rows: ProviderRow[]): ProviderGroup[] {
	const groups = new Map<string, ProviderGroup>();
	for (const row of rows) {
		const label = `${DOMAIN_LABELS[row.domain] ?? readable(row.domain)} · ${row.label}`;
		const group = groups.get(label) ?? { label, working: 0, off: 0, attention: 0 };
		if (row.status === 'active') group.working += row.n;
		else if (row.status === 'disabled') group.off += row.n;
		else group.attention += row.n;
		groups.set(label, group);
	}
	return [...groups.values()];
}

export function providerSummary(group: ProviderGroup): string {
	const parts = [`${group.working} working`];
	if (group.off > 0) parts.push(`${group.off} turned off`);
	return parts.join(' · ');
}
