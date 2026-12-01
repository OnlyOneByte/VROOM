let mounted = false;

export function markAppMounted(): void {
	mounted = true;
}

export function appMounted(): boolean {
	return mounted;
}
