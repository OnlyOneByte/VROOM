import { ApiError, NetworkError } from '#lib/utils/error-handling.ts';
import { onlineStatus } from '#lib/stores/offline.svelte.ts';

export function mayQueue(error: unknown): boolean {
	return (
		error instanceof NetworkError ||
		(error instanceof ApiError && [502, 503, 504].includes(error.statusCode ?? 0))
	);
}

export async function saveOrQueue<Sent, Queued>(
	send: () => Promise<Sent>,
	queue: () => Promise<Queued>
): Promise<Sent | Queued> {
	if (!onlineStatus.current) return queue();
	try {
		return await send();
	} catch (error) {
		if (mayQueue(error)) return queue();
		throw error;
	}
}
