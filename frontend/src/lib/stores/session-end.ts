let endSession: ((endedUserId: string | null) => void) | null = null;

export function provideSessionEnd(end: (endedUserId: string | null) => void): void {
	endSession = end;
}

export function endLocalSession(endedUserId: string | null): void {
	endSession?.(endedUserId);
}

let ownedPushEndpoint: { userId: string; endpoint: string } | null = null;

export function rememberPushEndpoint(userId: string | null, endpoint: string | null): void {
	ownedPushEndpoint = userId && endpoint ? { userId, endpoint } : null;
}

export function knownPushEndpoint(userId: string): string | null {
	return ownedPushEndpoint?.userId === userId ? ownedPushEndpoint.endpoint : null;
}
