let handler: () => void = () => {};

export function onAutoSyncRequest(run: () => void): void {
	handler = run;
}

export function requestAutoSync(): void {
	handler();
}
