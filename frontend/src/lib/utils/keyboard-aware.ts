const KEYBOARD_MIN_HEIGHT = 150;
const GAP = 12;
const EDITABLE =
	'input:not([type=checkbox]):not([type=radio]):not([type=button]):not([type=submit]):not([type=reset]):not([type=file]):not([type=range]):not([type=color]), textarea, select, [contenteditable="true"]';

function focusedField(): HTMLElement | null {
	const active = document.activeElement;
	return active instanceof HTMLElement && active.matches(EDITABLE) ? active : null;
}

function keepVisible(bar: HTMLElement, field: HTMLElement, viewport: VisualViewport) {
	if (!bar.isConnected || !field.isConnected || bar.contains(field)) return;
	const visibleTop = viewport.offsetTop;
	const barTop = bar.getBoundingClientRect().top;
	const visibleBottom = Math.min(
		barTop > visibleTop ? barTop : Infinity,
		visibleTop + viewport.height
	);
	const rect = field.getBoundingClientRect();
	if (rect.bottom > visibleBottom - GAP) {
		window.scrollBy({ top: rect.bottom - visibleBottom + GAP, behavior: 'instant' });
	} else if (rect.top < visibleTop + GAP) {
		window.scrollBy({ top: rect.top - visibleTop - GAP, behavior: 'instant' });
	}
}

// The window height with no keyboard, per width, so rotating back finds the old one.
function rotatedBaseline(
	baselines: Map<number, number>,
	fromWidth: number,
	toWidth: number,
	touch: boolean
): number {
	const from = baselines.get(fromWidth);
	if (!touch || from === undefined) return window.innerHeight;
	// A rotation swaps the screen's sides and keeps the browser's bars, so the new
	// height is the old width less the bars (new width minus old height).
	return Math.max(window.innerHeight, fromWidth + from - toWidth);
}

export function keyboardAware(bar: HTMLElement): { destroy: () => void } {
	const viewport = window.visualViewport;
	if (!viewport) return { destroy() {} };
	const touch = window.matchMedia?.('(pointer: coarse)').matches ?? false;
	const baselines = new Map([[window.innerWidth, window.innerHeight]]);
	let width = window.innerWidth;
	let resized = false;
	let frame = 0;
	let follow = 0;
	const update = (event?: Event) => {
		if (event?.type === 'resize') resized = true;
		cancelAnimationFrame(frame);
		cancelAnimationFrame(follow);
		frame = requestAnimationFrame(() => {
			const field = focusedField();
			const unzoomed = Math.abs(viewport.scale - 1) < 0.01;
			const w = window.innerWidth;
			const known = baselines.get(w);
			if (!field && unzoomed) {
				// On blur the keyboard is still closing, so only a resize may lower it.
				const h = window.innerHeight;
				baselines.set(w, resized || known === undefined ? h : Math.max(known, h));
			} else if (known === undefined) {
				baselines.set(w, rotatedBaseline(baselines, width, w, touch));
			}
			width = w;
			resized = false;
			const fullHeight = baselines.get(w) ?? window.innerHeight;
			// Only a focused field can move the footer; a resize alone just updates the baseline.
			const open = !!field && unzoomed && fullHeight - viewport.height > KEYBOARD_MIN_HEIGHT;
			bar.toggleAttribute('data-keyboard-open', open);
			if (open && field) follow = requestAnimationFrame(() => keepVisible(bar, field, viewport));
		});
	};
	viewport.addEventListener('resize', update);
	document.addEventListener('focusin', update);
	document.addEventListener('focusout', update);
	update();
	return {
		destroy() {
			cancelAnimationFrame(frame);
			cancelAnimationFrame(follow);
			viewport.removeEventListener('resize', update);
			document.removeEventListener('focusin', update);
			document.removeEventListener('focusout', update);
		}
	};
}
