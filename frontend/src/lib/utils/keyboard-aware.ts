const KEYBOARD_MIN_HEIGHT = 150;
const GAP = 12;
const EDITABLE =
	'input:not([type=checkbox]):not([type=radio]):not([type=button]):not([type=submit]):not([type=reset]):not([type=file]):not([type=range]):not([type=color]), textarea, select, [contenteditable="true"]';

function focusedField(): HTMLElement | null {
	const active = document.activeElement;
	return active instanceof HTMLElement && active.matches(EDITABLE) ? active : null;
}

function keepVisible(bar: HTMLElement, field: HTMLElement, viewport: VisualViewport) {
	if (bar.contains(field)) return;
	const visibleTop = viewport.offsetTop;
	const visibleBottom = Math.min(bar.getBoundingClientRect().top, visibleTop + viewport.height);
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
	let frame = 0;
	const update = () => {
		cancelAnimationFrame(frame);
		frame = requestAnimationFrame(() => {
			const field = focusedField();
			const open = !!field && window.innerHeight - viewport.height > KEYBOARD_MIN_HEIGHT;
			bar.toggleAttribute('data-keyboard-open', open);
			if (open && field) requestAnimationFrame(() => keepVisible(bar, field, viewport));
		});
	};
	viewport.addEventListener('resize', update);
	document.addEventListener('focusin', update);
	document.addEventListener('focusout', update);
	update();
	return {
		destroy() {
			cancelAnimationFrame(frame);
			viewport.removeEventListener('resize', update);
			document.removeEventListener('focusin', update);
			document.removeEventListener('focusout', update);
		}
	};
}
