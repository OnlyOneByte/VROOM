import type { ApiOptions } from '#lib/services/api-client.ts';

export const queuedFor = (owner: string | null | undefined): ApiOptions =>
	owner ? { headers: { 'X-Queued-For': owner } } : {};
