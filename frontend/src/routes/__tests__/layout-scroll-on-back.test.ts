import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/svelte';
import { createRawSnippet } from 'svelte';

type Navigation = { type: string; to: { scroll: { x: number; y: number } | null } };
type Hook = (navigation: Navigation) => void;

const hooks = vi.hoisted(() => ({ before: [] as Hook[], after: [] as Hook[] }));
const chaseScroll = vi.hoisted(() => vi.fn(() => () => {}));

vi.mock('$app/state', () => ({
	get page() {
		return { url: new URL('http://localhost/privacypolicy') };
	},
	updated: { current: false, check: vi.fn() }
}));
vi.mock('$app/navigation', () => ({
	goto: vi.fn(),
	beforeNavigate: (hook: Hook) => hooks.before.push(hook),
	afterNavigate: (hook: Hook) => hooks.after.push(hook)
}));
vi.mock('virtual:pwa-info', () => ({ pwaInfo: undefined }));
vi.mock('#lib/utils/scroll-restore.ts', () => ({ chaseScroll }));

global.fetch = vi.fn(() => Promise.resolve(new Response('{}', { status: 401 })));

const Layout = (await import('../+layout.svelte')).default;
const children = createRawSnippet(() => ({ render: () => '<p>Page</p>' }));

const TARGET = { x: 0, y: 900 };
const popstate: Navigation = { type: 'popstate', to: { scroll: TARGET } };
const link: Navigation = { type: 'link', to: { scroll: null } };

function navigate(before: Navigation | null, after: Navigation) {
	if (before) for (const hook of hooks.before) hook(before);
	for (const hook of hooks.after) hook(after);
	return vi.dynamicImportSettled();
}

beforeEach(() => {
	hooks.before = [];
	hooks.after = [];
	chaseScroll.mockClear();
	Object.defineProperty(window, 'scrollY', { value: 0, configurable: true, writable: true });
	render(Layout, { children });
});

describe('scroll on Back', () => {
	it('chases the saved position after Back when the page is still too short', async () => {
		await navigate(popstate, popstate);
		expect(chaseScroll).toHaveBeenCalledWith(TARGET);
	});

	it('leaves a link alone, even one followed before a Back finished', async () => {
		await navigate(popstate, link);
		expect(chaseScroll).not.toHaveBeenCalled();
	});

	it('still chases when late content shrinks the page and pulls the scroll up', async () => {
		(window as { scrollY: number }).scrollY = 30;
		for (const hook of hooks.before) hook(popstate);
		for (const hook of hooks.after) hook(popstate);
		(window as { scrollY: number }).scrollY = 0;
		await vi.dynamicImportSettled();
		expect(chaseScroll).toHaveBeenCalledWith(TARGET);
	});

	it('does not override a scroll the person made while the code loaded', async () => {
		for (const hook of hooks.before) hook(popstate);
		for (const hook of hooks.after) hook(popstate);
		(window as { scrollY: number }).scrollY = 120;
		await vi.dynamicImportSettled();
		expect(chaseScroll).not.toHaveBeenCalled();
	});

	it('does not chase after the person scrolls up while the code loaded', async () => {
		for (const hook of hooks.before) hook(popstate);
		for (const hook of hooks.after) hook(popstate);
		const calls = vi.mocked(window.addEventListener).mock.calls;
		const onWheel = calls.findLast(([type]) => type === 'wheel')?.[1] as () => void;
		onWheel();
		await vi.dynamicImportSettled();
		expect(chaseScroll).not.toHaveBeenCalled();
	});
});
