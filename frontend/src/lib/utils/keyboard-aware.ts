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

export function keyboardAware(bar: HTMLElement): { destroy: () => void } {
	const viewport = window.visualViewport;
	if (!viewport) return { destroy() {} };
	let fullHeight = window.innerHeight;
	let fullWidth = window.innerWidth;
	let frame = 0;
	let follow = 0;
	const update = () => {
		cancelAnimationFrame(frame);
		cancelAnimationFrame(follow);
		frame = requestAnimationFrame(() => {
			if (window.innerWidth !== fullWidth) {
				fullWidth = window.innerWidth;
				fullHeight = window.innerHeight;
			}
			const field = focusedField();
			if (!field) fullHeight = Math.max(fullHeight, window.innerHeight);
			const unzoomed = Math.abs(viewport.scale - 1) < 0.01;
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
