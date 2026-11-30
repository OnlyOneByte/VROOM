import { describe, it, expect, vi, beforeEach } from 'vitest';
import { isPublicRoute, isProtectedRoute, publicRoutes, handleRouteProtection } from '../auth';
import { goto } from '$app/navigation';

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));

const AUTHED_ROUTES = [
	'/dashboard',
	'/vehicles',
	'/expenses',
	'/analytics',
	'/settings',
	'/insurance',
	'/reminders',
	'/profile',
	'/trips'
];

const PUBLIC_ROUTES = ['/', '/auth', '/privacypolicy', '/termsofservice'];

describe('route classification (deny-by-default)', () => {
	it('treats exactly the marketing/sign-in/legal routes as public', () => {
		for (const r of PUBLIC_ROUTES) {
			expect(isPublicRoute(r), `${r} should be public`).toBe(true);
			expect(isProtectedRoute(r), `${r} should NOT be protected`).toBe(false);
		}
	});

	it('protects every authed route — including the ones a manual allowlist forgot', () => {
		for (const r of AUTHED_ROUTES) {
			expect(isProtectedRoute(r), `${r} must be protected`).toBe(true);
			expect(isPublicRoute(r), `${r} must not be public`).toBe(false);
		}
	});

	it('protects sub-paths of authed routes', () => {
		for (const r of ['/vehicles/abc123', '/expenses/abc/edit', '/insurance/xyz/terms/new']) {
			expect(isProtectedRoute(r), `${r} must be protected`).toBe(true);
		}
	});

	it('treats sub-paths of public routes as public', () => {
		expect(isPublicRoute('/auth/anything')).toBe(true);
	});

	it("does NOT let the root '/' make every path public", () => {
		expect(isPublicRoute('/dashboard')).toBe(false);
		expect(publicRoutes).toContain('/');
	});

	it('does not treat a route that merely shares a name prefix as public', () => {
		expect(isProtectedRoute('/trips')).toBe(true);
		expect(isProtectedRoute('/terms-of-use')).toBe(true);
	});
});

describe('handleRouteProtection redirects', () => {
	beforeEach(() => vi.clearAllMocks());

	it('does nothing while auth is still loading', () => {
		handleRouteProtection('/dashboard', false, true);
		expect(goto).not.toHaveBeenCalled();
	});

	it('redirects a logged-out user off a protected route to /auth', () => {
		for (const r of AUTHED_ROUTES) {
			vi.clearAllMocks();
			handleRouteProtection(r, false, false);
			expect(goto, `${r} should bounce to /auth when logged out`).toHaveBeenCalledWith('/auth');
		}
	});

	it('does NOT redirect a logged-out user off a public route', () => {
		for (const r of PUBLIC_ROUTES) {
			vi.clearAllMocks();
			handleRouteProtection(r, false, false);
			expect(goto, `${r} should not redirect when logged out`).not.toHaveBeenCalled();
		}
	});

	it('sends an authed user from / and /auth to the dashboard', () => {
		for (const r of ['/', '/auth']) {
			vi.clearAllMocks();
			handleRouteProtection(r, true, false);
			expect(goto, `${r} should redirect an authed user to /dashboard`).toHaveBeenCalledWith(
				'/dashboard'
			);
		}
	});

	it('lets an authed user READ the legal pages (no redirect away)', () => {
		for (const r of ['/privacypolicy', '/termsofservice']) {
			vi.clearAllMocks();
			handleRouteProtection(r, true, false);
			expect(goto, `${r} must be readable while signed in`).not.toHaveBeenCalled();
		}
	});

	it('lets an authed user stay on a protected route', () => {
		handleRouteProtection('/insurance', true, false);
		expect(goto).not.toHaveBeenCalled();
	});
	it('sends an admin with setup pending to /setup from app pages, / and /auth', () => {
		for (const path of ['/dashboard', '/', '/auth', '/settings/server']) {
			handleRouteProtection(path, true, false, true);
		}
		expect(vi.mocked(goto).mock.calls).toEqual(
			Array.from({ length: 4 }, () => ['/setup', { replaceState: true }])
		);
	});

	it('leaves an admin with setup pending on /setup and on the legal pages', () => {
		for (const path of ['/setup', '/privacypolicy', '/termsofservice']) {
			handleRouteProtection(path, true, false, true);
		}
		expect(goto).not.toHaveBeenCalled();
	});

	it('never sends a signed-out visitor to /setup', () => {
		handleRouteProtection('/dashboard', false, false, true);
		expect(goto).toHaveBeenCalledWith('/auth');
	});
});
