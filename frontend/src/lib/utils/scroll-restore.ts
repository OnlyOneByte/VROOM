const USER_INPUT = ['wheel', 'touchstart', 'keydown', 'pointerdown'] as const;
export const RESTORE_WINDOW_MS = 4000;

export function chaseScroll(target: { x: number; y: number }): () => void {
	const apply = () => {
		if (Math.abs(window.scrollY - target.y) > 1) window.scrollTo(target.x, target.y);
	};
	const observer = new ResizeObserver(apply);
	const stop = () => {
		observer.disconnect();
		clearTimeout(timer);
		for (const type of USER_INPUT) window.removeEventListener(type, stop, true);
	};
	const timer = setTimeout(stop, RESTORE_WINDOW_MS);
	for (const type of USER_INPUT) {
		window.addEventListener(type, stop, { capture: true, passive: true });
	}
	observer.observe(document.body);
	apply();
	return stop;
}

export async function loadBackTo(
	count: number,
	list: { readonly loaded: number; readonly total: number },
	loadMore: () => Promise<void>
): Promise<void> {
	while (list.loaded < Math.min(count, list.total)) {
		const before = list.loaded;
		await loadMore();
		if (list.loaded === before) return;
	}
}
