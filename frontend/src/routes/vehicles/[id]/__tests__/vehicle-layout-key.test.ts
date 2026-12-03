import { describe, expect, test, vi } from 'vitest';
import { flushSync, createRawSnippet, onMount } from 'svelte';
import { render } from '@testing-library/svelte';
import { fakePage } from './fake-page.svelte.ts';

vi.mock('$app/state', () => ({
	get page() {
		return fakePage;
	}
}));

const Layout = (await import('../+layout.svelte')).default;

describe('the car route layout', () => {
	test('a jump to another car mounts the page afresh; the same car keeps it', () => {
		const mounts: string[] = [];
		const children = createRawSnippet(() => ({
			render: () => '<p>car page</p>',
			setup: () => {
				onMount(() => {
					mounts.push(fakePage.params['id'] ?? '');
				});
			}
		}));
		render(Layout, { props: { children } });
		flushSync();
		expect(mounts).toEqual(['car-a']);

		fakePage.params = { id: 'car-b' };
		flushSync();
		expect(mounts).toEqual(['car-a', 'car-b']);

		fakePage.params = { id: 'car-b' };
		flushSync();
		expect(mounts).toEqual(['car-a', 'car-b']);
	});
});
