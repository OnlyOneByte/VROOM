let endSession: ((endedUserId: string | null) => void) | null = null;

export function provideSessionEnd(end: (endedUserId: string | null) => void): void {
	endSession = end;
}

export function endLocalSession(endedUserId: string | null): void {
	endSession?.(endedUserId);
}
