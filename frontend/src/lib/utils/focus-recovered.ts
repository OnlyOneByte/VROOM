import { focusMainHeading } from '#lib/utils/focus.ts';

export function focusTitleIn(section: Element | null): void {
	const title = section?.querySelector<HTMLElement>('[data-slot="card-title"], h2, h3, h4');
	if (!title) return focusMainHeading();
	if (!title.hasAttribute('tabindex')) title.tabIndex = -1;
	title.focus({ preventScroll: true });
}
