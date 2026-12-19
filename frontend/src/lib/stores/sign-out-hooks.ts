const signOutHooks: Array<() => void> = [];

export function onSignOut(hook: () => void): void {
	signOutHooks.push(hook);
}

export function runSignOutHooks(): void {
	for (const hook of signOutHooks) {
		try {
			hook();
		} catch (hookError) {
			console.error(hookError);
		}
	}
}
