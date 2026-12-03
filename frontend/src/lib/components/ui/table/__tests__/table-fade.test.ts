import { afterEach, describe, expect, test } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/svelte';
import { createRawSnippet } from 'svelte';
import Table from '../table.svelte';

const cells = createRawSnippet(() => ({
	render: () => '<tbody><tr><td>Dec ’26</td></tr></tbody>'
}));

function sized(el: HTMLElement, scrollWidth: number, clientWidth: number, scrollLeft = 0) {
	Object.defineProperty(el, 'scrollWidth', { configurable: true, value: scrollWidth });
	Object.defineProperty(el, 'clientWidth', { configurable: true, value: clientWidth });
	Object.defineProperty(el, 'scrollLeft', { configurable: true, value: scrollLeft });
}

afterEach(cleanup);

describe('Table overflow cue', () => {
	test('a table that fits has no fade', () => {
		const { container } = render(Table, { props: { children: cells } });
		const box = container.querySelector<HTMLElement>('[data-slot="table-container"]')!;
		sized(box, 300, 300);
		fireEvent.scroll(box);
		expect(box.getAttribute('style') ?? '').not.toContain('mask-image');
	});

	test('a wider table fades at the edge that has more columns, and at both once scrolled', async () => {
		const { container } = render(Table, { props: { children: cells } });
		const box = container.querySelector<HTMLElement>('[data-slot="table-container"]')!;
		sized(box, 600, 300);
		await fireEvent.scroll(box);
		expect(box.style.maskImage || box.getAttribute('style')).toMatch(
			/linear-gradient\(to right, black, black calc\(100% - 24px\), transparent\)/
		);
		sized(box, 600, 300, 150);
		await fireEvent.scroll(box);
		expect(box.getAttribute('style')).toMatch(/transparent, black 24px/);
		expect(box.getAttribute('style')).toMatch(/black calc\(100% - 24px\), transparent/);
	});
});
