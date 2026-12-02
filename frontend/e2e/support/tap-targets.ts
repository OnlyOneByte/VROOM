import type { Page } from '@playwright/test';

export const MIN_TAP_TARGET = 40;

export interface SmallTarget {
	name: string;
	width: number;
	height: number;
}

export function clippedPlaceholders(page: Page): Promise<string[]> {
	return page.evaluate(() => {
		const probe = document.body.appendChild(document.createElement('span'));
		probe.style.cssText = 'position:absolute;visibility:hidden;white-space:pre';
		const clipped: string[] = [];
		for (const input of document.querySelectorAll<HTMLInputElement>('main input[placeholder]')) {
			if (input.getBoundingClientRect().width < 2) continue;
			const style = getComputedStyle(input, '::placeholder');
			for (const key of [
				'fontFamily',
				'fontSize',
				'fontWeight',
				'fontStyle',
				'letterSpacing'
			] as const)
				probe.style[key] = style[key];
			probe.textContent = input.placeholder;
			const box = getComputedStyle(input);
			const insets = [
				'borderLeftWidth',
				'paddingLeft',
				'paddingRight',
				'borderRightWidth'
			] as const;
			const room = insets.reduce(
				(left, key) => left - parseFloat(box[key]),
				input.getBoundingClientRect().width
			);
			if (probe.getBoundingClientRect().width > room + 0.5) clipped.push(input.placeholder);
		}
		probe.remove();
		return clipped;
	});
}

export function smallTapTargets(page: Page, min = MIN_TAP_TARGET): Promise<SmallTarget[]> {
	return page.evaluate(min => {
		const CONTROLS =
			'a[href], button, summary, select, input:not([type="hidden"]), [role="button"], [role="tab"], [role="radio"], [role="checkbox"], [role="switch"], [role="link"]';

		function px(value: string): number {
			const n = parseFloat(value);
			return Number.isFinite(n) ? n : 0;
		}

		function grow(el: Element, rect: DOMRect, pseudo: '::before' | '::after') {
			const style = getComputedStyle(el, pseudo);
			if (style.content === 'none' || style.position !== 'absolute') return null;
			if (style.pointerEvents === 'none') return null;
			let block: Element | null = el;
			while (block && getComputedStyle(block).position === 'static') block = block.parentElement;
			if (!block) return null;
			const box = block === el ? rect : block.getBoundingClientRect();
			const fromInsets = {
				width: box.width - px(style.left) - px(style.right),
				height: box.height - px(style.top) - px(style.bottom)
			};
			return {
				width: style.width.endsWith('px') ? px(style.width) : fromInsets.width,
				height: style.height.endsWith('px') ? px(style.height) : fromInsets.height
			};
		}

		function hitBox(el: Element) {
			const rect = el.getBoundingClientRect();
			let width = rect.width;
			let height = rect.height;
			for (const pseudo of ['::before', '::after'] as const) {
				const box = grow(el, rect, pseudo);
				if (box) {
					width = Math.max(width, box.width);
					height = Math.max(height, box.height);
				}
			}
			const labels = [...((el as HTMLInputElement).labels ?? [])];
			const wrapping = el.closest('label');
			if (wrapping?.control === el && !labels.includes(wrapping)) labels.push(wrapping);
			for (const label of labels) {
				const box = label.getBoundingClientRect();
				width = Math.max(width, Math.max(rect.right, box.right) - Math.min(rect.left, box.left));
				height = Math.max(height, Math.max(rect.bottom, box.bottom) - Math.min(rect.top, box.top));
			}
			return { width, height };
		}

		function visible(el: Element): boolean {
			const rect = el.getBoundingClientRect();
			if (rect.width < 2 || rect.height < 2) return false;
			if (el.closest('[aria-hidden="true"], [inert], .sr-only')) return false;
			const style = getComputedStyle(el);
			return style.visibility !== 'hidden' && style.opacity !== '0';
		}

		function inRunningText(el: Element): boolean {
			if (el.tagName !== 'A') return false;
			const parent = el.parentElement;
			if (!parent || !['P', 'LI'].includes(parent.tagName)) return false;
			return [...parent.childNodes].some(
				node => node !== el && node.nodeType === Node.TEXT_NODE && node.textContent?.trim()
			);
		}

		function nameOf(el: Element): string {
			const text =
				el.getAttribute('aria-label') ??
				(el as HTMLInputElement).labels?.[0]?.textContent ??
				el.textContent ??
				'';
			const name = text.replace(/\s+/g, ' ').trim().slice(0, 40);
			return `${el.tagName.toLowerCase()} "${name}"`;
		}

		const found: { name: string; width: number; height: number }[] = [];
		for (const el of document.querySelectorAll(CONTROLS)) {
			if (!visible(el) || inRunningText(el)) continue;
			const { width, height } = hitBox(el);
			if (width + 0.5 < min || height + 0.5 < min) {
				found.push({ name: nameOf(el), width: Math.round(width), height: Math.round(height) });
			}
		}
		return found;
	}, min);
}
