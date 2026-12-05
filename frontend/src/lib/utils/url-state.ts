import { goto } from '$app/navigation';

export function replaceUrl(url: URL): ReturnType<typeof goto> {
	// eslint-disable-next-line svelte/no-navigation-without-resolve -- same route, only the query changes
	return goto(`${url.pathname}${url.search}${url.hash}`, { replace: true, reset: false });
}

export function replaceQuery(
	params: Record<string, string | null | undefined>,
	from: { href: string } = location
): ReturnType<typeof goto> {
	const url = new URL(from.href);
	for (const [key, value] of Object.entries(params)) {
		if (value) url.searchParams.set(key, value);
		else url.searchParams.delete(key);
	}
	if (url.href === from.href) return Promise.resolve();
	return replaceUrl(url);
}

export function returnToValue(path: string): string {
	return encodeURIComponent(path).replaceAll('%2F', '/');
}
