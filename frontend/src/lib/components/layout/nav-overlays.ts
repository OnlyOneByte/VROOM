import { signupApi } from '#lib/services/signup-api.ts';
import { hasAdminAccess } from '#lib/utils/admin-access.ts';

export { default as NavPopover } from './NavPopover.svelte';
export { default as NavSheet } from './NavSheet.svelte';
export { default as SignOutButton } from './SignOutButton.svelte';
export { default as InstallAppButton } from './InstallAppButton.svelte';

export async function adminAccess(): Promise<boolean> {
	try {
		return hasAdminAccess(await signupApi.serverRules());
	} catch {
		return false;
	}
}
