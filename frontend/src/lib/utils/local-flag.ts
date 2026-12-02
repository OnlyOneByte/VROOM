export function readFlag(key: string): boolean {
	try {
		return typeof localStorage !== 'undefined' && localStorage.getItem(key) === '1';
	} catch {
		return false;
	}
}

export function setFlag(key: string): boolean {
	try {
		localStorage.setItem(key, '1');
		return true;
	} catch {
		return false;
	}
}
