import { goto } from '$app/navigation';
import { resolve } from '$app/paths';
import { routes } from '#lib/routes.ts';

export const publicRoutes = ['/', '/auth', '/privacypolicy', '/termsofservice'];

const authRedirectRoutes = ['/auth'];

const legalRoutes = ['/privacypolicy', '/termsofservice'];

function matchesRoute(pathname: string, routeList: string[]): boolean {
	return routeList.some(route => {
		if (route === '/') return pathname === '/';
		return pathname === route || pathname.startsWith(`${route}/`);
	});
}

export function isPublicRoute(pathname: string): boolean {
	return matchesRoute(pathname, publicRoutes);
}

export function isProtectedRoute(pathname: string): boolean {
	return !isPublicRoute(pathname);
}

export function handleRouteProtection(
	pathname: string,
	isAuthenticated: boolean,
	isLoading: boolean,
	setupPending = false
) {
	if (isLoading) return;

	if (!isAuthenticated) {
		if (isProtectedRoute(pathname)) goto(resolve(routes.auth));
		return;
	}

	if (setupPending && pathname !== routes.setup && !matchesRoute(pathname, legalRoutes)) {
		goto(resolve(routes.setup), { replaceState: true });
		return;
	}

	if (pathname === '/' || matchesRoute(pathname, authRedirectRoutes)) {
		goto(resolve(routes.dashboard));
	}
}
