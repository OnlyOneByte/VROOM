<script lang="ts">
	import type { Snippet } from 'svelte';

	let { filters, carsText, carCount }: { filters?: Snippet; carsText?: string; carCount?: number } =
		$props();
</script>

<span data-testid="explore-scope" hidden>{carsText}|{carCount ?? ''}</span>
{@render filters?.()}
