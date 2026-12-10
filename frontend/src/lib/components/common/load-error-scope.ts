import { getContext, setContext } from 'svelte';

const KEY = Symbol('load-error-scope');

export interface LoadErrorScope {
	add(): void;
	remove(): void;
}

export function provideLoadErrorScope(scope: LoadErrorScope) {
	setContext(KEY, scope);
}

export function loadErrorScope(): LoadErrorScope | undefined {
	return getContext<LoadErrorScope | undefined>(KEY);
}
