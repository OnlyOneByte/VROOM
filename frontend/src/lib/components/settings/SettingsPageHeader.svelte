<script lang="ts">
	import { ArrowLeft } from '@lucide/svelte';
	import { MediaQuery } from 'svelte/reactivity';
	import { resolve } from '$app/paths';
	import PageHeader from '#lib/components/common/page-header.svelte';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { routes } from '#lib/routes.ts';

	type Parent = {
		route:
			| typeof routes.settings
			| typeof routes.settingsData
			| typeof routes.settingsConnections
			| typeof routes.settingsAccount;
		label: string;
	};

	let {
		title,
		description,
		parent = { route: routes.settings, label: 'Settings' }
	}: { title: string; description?: string; parent?: Parent } = $props();

	const wide = new MediaQuery('min-width: 1024px');
</script>

{#snippet backToParent()}
	<Button
		variant="ghost"
		size="icon-lg"
		class="shrink-0"
		aria-label="Back to {parent.label}"
		href={resolve(parent.route)}
	>
		<ArrowLeft class="size-5" aria-hidden="true" />
	</Button>
{/snippet}

<div class="mb-6">
	<PageHeader {title} {description} back={wide.current ? undefined : backToParent} />
</div>
