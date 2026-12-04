import { beforeNavigate, snapshot } from '$app/navigation';

export function keepDraftOnBack<T>(options: {
	id: string;
	capture: () => T;
	restore: (draft: T) => void;
}): void {
	let leavingByGoto = false;
	beforeNavigate(navigation => {
		leavingByGoto = navigation.type === 'goto';
	});
	snapshot<T | null>({
		id: options.id,
		capture: () => (leavingByGoto ? null : options.capture()),
		restore: draft => {
			if (draft !== null) options.restore(draft);
		}
	});
}
