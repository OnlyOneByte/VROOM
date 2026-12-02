<script lang="ts">
	import { onMount } from 'svelte';
	import { goto } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { routes } from '#lib/routes.ts';
	import { signupApi } from '#lib/services/signup-api.ts';
	import { adminTabs, type AdminTab } from '#lib/utils/admin-access.ts';

	async function firstTab(): Promise<AdminTab['href']> {
		try {
			return adminTabs(await signupApi.serverRules())[0]?.href ?? routes.adminUsers;
		} catch {
			return routes.adminUsers;
		}
	}

	onMount(async () => {
		void goto(resolve(await firstTab()), { replaceState: true });
	});
</script>
