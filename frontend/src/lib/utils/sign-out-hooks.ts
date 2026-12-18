const hooks = new Set<() => void>();

export function onSignOut(hook: () => void): () => void {
	hooks.add(hook);
	return () => hooks.delete(hook);
}

export function runSignOutHooks(): void {
	for (const hook of hooks) {
		try {
			hook();
		} catch (error) {
			if (import.meta.env.DEV) console.warn('A sign-out hook failed:', error);
		}
	}
}
