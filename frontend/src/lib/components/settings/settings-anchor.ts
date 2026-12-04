import { landOn } from '#lib/utils/focus.ts';

const ANCHOR_WAIT_MS = 5000;

export function landOnAnchor(id: string): () => void {
	let stopPin: (() => void) | undefined;
	const tryLand = () => {
		const target = document.getElementById(id);
		if (!target) return false;
		stopPin = landOn(target);
		return true;
	};
	if (tryLand()) return () => stopPin?.();
	const observer = new MutationObserver(() => {
		if (tryLand()) observer.disconnect();
	});
	observer.observe(document.body, { childList: true, subtree: true });
	const timer = setTimeout(() => observer.disconnect(), ANCHOR_WAIT_MS);
	return () => {
		observer.disconnect();
		clearTimeout(timer);
		stopPin?.();
	};
}
