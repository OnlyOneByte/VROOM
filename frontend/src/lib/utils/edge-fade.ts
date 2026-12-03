const EDGE = 24;

export function fadeMask(start: boolean, end: boolean): string {
	if (!start && !end) return 'none';
	const from = start ? `transparent, black ${EDGE}px` : 'black';
	const to = end ? `black calc(100% - ${EDGE}px), transparent` : 'black';
	return `linear-gradient(to right, ${from}, ${to})`;
}

export const EDGE_FADE_CLASS =
	'[mask-image:var(--edge-fade,none)] forced-colors:[mask-image:none] print:[mask-image:none]';

export const EDGE_FADE_RING = 'has-[>:focus-visible]:ring-[3px] has-[>:focus-visible]:ring-ring/50';

export function edgeFade(node: HTMLElement, options: { start?: boolean } = {}) {
	function update() {
		const { scrollLeft, scrollWidth, clientWidth } = node;
		const start = options.start !== false && scrollLeft > 4;
		node.style.setProperty(
			'--edge-fade',
			fadeMask(start, scrollLeft + clientWidth < scrollWidth - 4)
		);
	}
	const observer = new ResizeObserver(update);
	observer.observe(node);
	if (node.firstElementChild) observer.observe(node.firstElementChild);
	node.addEventListener('scroll', update, { passive: true });
	return {
		destroy() {
			observer.disconnect();
			node.removeEventListener('scroll', update);
		}
	};
}
