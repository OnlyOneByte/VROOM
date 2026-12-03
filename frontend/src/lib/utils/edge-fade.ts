const EDGE = 24;

export function fadeMask(start: boolean, end: boolean): string {
	if (!start && !end) return '';
	const from = start ? `transparent, black ${EDGE}px` : 'black';
	const to = end ? `black calc(100% - ${EDGE}px), transparent` : 'black';
	return `linear-gradient(to right, ${from}, ${to})`;
}

export function edgeFade(node: HTMLElement) {
	function update() {
		const { scrollLeft, scrollWidth, clientWidth } = node;
		node.style.maskImage = fadeMask(scrollLeft > 4, scrollLeft + clientWidth < scrollWidth - 4);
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
