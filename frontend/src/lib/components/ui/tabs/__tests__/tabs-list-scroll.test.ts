import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import TabsFixture from './TabsFixture.svelte';

const LIST_WIDTH = 200;
const TAB_WIDTH = 110;
const TAB_GAP = 120;
const rect = (left: number, width: number) =>
	({ left, right: left + width, top: 0, bottom: 40, width, height: 40, x: left, y: 0 }) as DOMRect;

let scrollBy: ReturnType<typeof vi.fn>;
const originalScrollBy = HTMLElement.prototype.scrollBy;

beforeEach(() => {
	vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
		if (this.getAttribute('role') === 'tablist') return rect(0, LIST_WIDTH);
		if (this.getAttribute('role') === 'tab') {
			const index = [...(this.parentElement?.children ?? [])].indexOf(this);
			return rect(index * TAB_GAP, TAB_WIDTH);
		}
		return rect(0, 0);
	});
	vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockImplementation(function (
		this: HTMLElement
	) {
		return this.getAttribute('role') === 'tablist' ? 3 * TAB_GAP : 0;
	});
	vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (
		this: HTMLElement
	) {
		return this.getAttribute('role') === 'tablist' ? LIST_WIDTH : 0;
	});
	scrollBy = vi.fn();
	HTMLElement.prototype.scrollBy = scrollBy as unknown as typeof HTMLElement.prototype.scrollBy;
});

afterEach(() => {
	vi.restoreAllMocks();
	HTMLElement.prototype.scrollBy = originalScrollBy;
});

describe('TabsList on a narrow screen', () => {
	test('a tab selected on first paint is scrolled into view at once', async () => {
		render(TabsFixture, { value: 'three' });

		await waitFor(() =>
			expect(scrollBy).toHaveBeenCalledWith({
				left: 2 * TAB_GAP + TAB_WIDTH - LIST_WIDTH + 24,
				behavior: 'instant'
			})
		);
	});

	test('tapping a tab scrolls the list so the whole tab shows', async () => {
		render(TabsFixture, { value: 'three' });
		await waitFor(() => expect(scrollBy).toHaveBeenCalled());
		scrollBy.mockClear();

		await fireEvent.click(screen.getByRole('tab', { name: 'One' }));

		await waitFor(() => expect(scrollBy).toHaveBeenCalledWith({ left: -24, behavior: 'smooth' }));
	});

	test('the list fades out at the edge it can still scroll towards', async () => {
		render(TabsFixture);

		await waitFor(() =>
			expect(screen.getByRole('tablist').getAttribute('style')).toContain('mask-image')
		);
		expect(screen.getByRole('tablist').getAttribute('style')).toContain('transparent)');
		expect(screen.getByRole('tablist').getAttribute('style')).not.toContain('transparent, black');
	});
});
