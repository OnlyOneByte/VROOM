let handleRequest: (() => void) | null = null;

export function onAutoSyncRequest(handler: () => void): void {
	handleRequest = handler;
}

export function requestAutoSync(): void {
	handleRequest?.();
}
