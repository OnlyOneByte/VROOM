const HEIGHT_VAR = '--sticky-actions-height';

export const TOAST_CLEARANCE = `max(6.5rem, calc(var(${HEIGHT_VAR}, 0px) + 0.5rem))`;

export function clearToasts(node: HTMLElement): { destroy: () => void } {
	const root = document.documentElement;
	const update = () => {
		const sticky = getComputedStyle(node).position === 'sticky';
		root.style.setProperty(HEIGHT_VAR, sticky ? `${node.offsetHeight}px` : '0px');
	};
	const observer = new ResizeObserver(update);
	observer.observe(node);
	update();
	return {
		destroy() {
			observer.disconnect();
			root.style.removeProperty(HEIGHT_VAR);
		}
	};
}
