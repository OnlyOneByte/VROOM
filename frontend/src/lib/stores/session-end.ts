let endSession: (() => void) | null = null;

export function provideSessionEnd(end: () => void): void {
	endSession = end;
}

export function endLocalSession(): void {
	endSession?.();
}
