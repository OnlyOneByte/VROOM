<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import { ChevronRight, Download } from '@lucide/svelte';
	import { promptInstall, pwaInstallState } from '#lib/utils/pwa.ts';
	import { gotoDynamic } from '#lib/utils/navigation.ts';
	import { routes } from '#lib/routes.ts';

	let {
		sheet = false,
		onclose,
		oninstalled
	}: { sheet?: boolean; onclose: () => void; oninstalled: () => void } = $props();

	async function install() {
		onclose();
		if (pwaInstallState.canInstall) {
			if (await promptInstall()) oninstalled();
			return;
		}
		await gotoDynamic(`${routes.settingsConnections}#install`);
	}
</script>

{#if sheet}
	<button
		type="button"
		class="flex min-h-12 w-full items-center gap-3 rounded-md px-1 text-left text-base font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
		onclick={install}
	>
		<Download class="h-5 w-5 text-muted-foreground" aria-hidden="true" />
		<span class="flex-1">{m.nav_install_app()}</span>
		<ChevronRight class="h-4 w-4 text-muted-foreground" aria-hidden="true" />
	</button>
{:else}
	<button
		type="button"
		class="flex w-full items-center gap-3 rounded-[var(--r-md)] px-3 py-2 text-sm font-medium text-muted-foreground hover:bg-sunk hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
		onclick={install}
	>
		<Download class="h-5 w-5" aria-hidden="true" />
		{m.nav_install_app()}
	</button>
{/if}
