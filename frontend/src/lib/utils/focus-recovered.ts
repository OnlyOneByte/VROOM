import { focusMainHeading } from '#lib/utils/focus.ts';

const TITLE = '[data-slot="card-title"], h2, h3, h4';
const WATCH_MS = 5000;

function keepFocusWhenRemoved(title: HTMLElement): void {
	const stop = () => {
		observer.disconnect();
		clearTimeout(timer);
	};
	const observer = new MutationObserver(() => {
		const lost = document.activeElement === document.body || document.activeElement === null;
		if (title.isConnected && document.activeElement === title) return;
		stop();
		if (!title.isConnected && lost) focusMainHeading();
	});
	const timer = setTimeout(stop, WATCH_MS);
	observer.observe(document.body, { childList: true, subtree: true });
}

export function focusTitleIn(recovered: Element[]): void {
	const title = recovered
		.map(element => (element.matches(TITLE) ? element : element.querySelector(TITLE)))
		.find(element => element instanceof HTMLElement);
	if (!(title instanceof HTMLElement)) return focusMainHeading();
	if (!title.hasAttribute('tabindex')) title.tabIndex = -1;
	title.focus({ preventScroll: true });
	keepFocusWhenRemoved(title);
}
