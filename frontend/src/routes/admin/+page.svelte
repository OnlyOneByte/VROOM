<script lang="ts">
	import { onMount } from 'svelte';
	import { goto } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { routes } from '#lib/routes.ts';
	import { Skeleton } from '#lib/components/ui/skeleton/index.ts';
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

<div class="mx-auto w-full max-w-5xl space-y-6" data-testid="admin-loading" aria-busy="true">
	<span class="sr-only" role="status">Opening admin</span>
	<Skeleton class="h-16 w-48 rounded-lg" />
	<Skeleton class="h-11 w-full rounded-lg" />
	<Skeleton class="h-64 w-full rounded-xl" />
</div>
