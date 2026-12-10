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

function heightAfterRotationKeepingBrowserBars(
	keyboardlessHeightByWidth: Map<number, number>,
	fromWidth: number,
	toWidth: number,
	touch: boolean
): number {
	const fromHeight = keyboardlessHeightByWidth.get(fromWidth);
	if (!touch || fromHeight === undefined) return window.innerHeight;
	const browserBars = toWidth - fromHeight;
	const notARotation = browserBars < 0;
	if (notARotation) return window.innerHeight;
	return Math.max(window.innerHeight, fromWidth - browserBars);
}

function onlyFocusedFieldMovesFooter(
	field: HTMLElement | null,
	unzoomed: boolean,
	keyboardlessHeight: number,
	visibleHeight: number
): field is HTMLElement {
	return !!field && unzoomed && keyboardlessHeight - visibleHeight > KEYBOARD_MIN_HEIGHT;
}

export function keyboardAware(bar: HTMLElement): { destroy: () => void } {
	const viewport = window.visualViewport;
	if (!viewport) return { destroy() {} };
	const touch = window.matchMedia?.('(pointer: coarse)').matches ?? false;
	const keyboardlessHeightByWidth = new Map([[window.innerWidth, window.innerHeight]]);
	let width = window.innerWidth;
	let resizedSinceLastFrame = false;
	let frame = 0;
	let follow = 0;
	const update = (event?: Event) => {
		if (event?.type === 'resize') resizedSinceLastFrame = true;
		cancelAnimationFrame(frame);
		cancelAnimationFrame(follow);
		frame = requestAnimationFrame(() => {
			const field = focusedField();
			const unzoomed = Math.abs(viewport.scale - 1) < 0.01;
			const w = window.innerWidth;
			const known = keyboardlessHeightByWidth.get(w);
			if (!field && unzoomed) {
				const h = window.innerHeight;
				const onlyResizeLowersWhileKeyboardCloses =
					resizedSinceLastFrame || known === undefined ? h : Math.max(known, h);
				keyboardlessHeightByWidth.set(w, onlyResizeLowersWhileKeyboardCloses);
			} else if (known === undefined) {
				keyboardlessHeightByWidth.set(
					w,
					heightAfterRotationKeepingBrowserBars(keyboardlessHeightByWidth, width, w, touch)
				);
			}
			width = w;
			resizedSinceLastFrame = false;
			const keyboardlessHeight = keyboardlessHeightByWidth.get(w) ?? window.innerHeight;
			const open = onlyFocusedFieldMovesFooter(
				field,
				unzoomed,
				keyboardlessHeight,
				viewport.height
			);
			bar.toggleAttribute('data-keyboard-open', open);
			if (open) follow = requestAnimationFrame(() => keepVisible(bar, field, viewport));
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
