import { ApiError, NetworkError } from '#lib/utils/error-handling.ts';

export function mayQueue(error: unknown): boolean {
	return (
		error instanceof NetworkError ||
		(error instanceof ApiError && [502, 503, 504].includes(error.statusCode ?? 0))
	);
}
