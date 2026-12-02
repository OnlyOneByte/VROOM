export function readFlag(key: string): boolean {
	try {
		return typeof localStorage !== 'undefined' && localStorage.getItem(key) === '1';
	} catch {
		return false;
	}
}

export function setFlag(key: string): void {
	try {
		localStorage.setItem(key, '1');
	} catch {
		return;
	}
}
