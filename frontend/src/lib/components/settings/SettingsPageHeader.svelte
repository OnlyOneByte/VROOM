<script lang="ts">
	import { ArrowLeft } from '@lucide/svelte';
	import { MediaQuery } from 'svelte/reactivity';
	import { resolve } from '$app/paths';
	import PageHeader from '#lib/components/common/page-header.svelte';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { routes } from '#lib/routes.ts';

	let { title, description }: { title: string; description?: string } = $props();

	const wide = new MediaQuery('min-width: 1024px');
</script>

{#snippet backToHub()}
	<Button
		variant="ghost"
		size="icon-lg"
		class="shrink-0"
		aria-label="Back to Settings"
		href={resolve(routes.settings)}
	>
		<ArrowLeft class="size-5" aria-hidden="true" />
	</Button>
{/snippet}

<div class="mb-6">
	<PageHeader {title} {description} back={wide.current ? undefined : backToHub} />
</div>
