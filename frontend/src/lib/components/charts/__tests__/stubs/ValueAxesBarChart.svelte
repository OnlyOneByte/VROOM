<script lang="ts">
	import type { Snippet } from 'svelte';

	type Layer = { context: typeof context };
	let { grid, axis }: { grid?: Snippet<[Layer]> | boolean; axis?: Snippet<[Layer]> | boolean } =
		$props();

	const yScale = Object.assign((value: number) => 200 - value / 5, {
		ticks: () => [0, 250, 500, 750, 1000]
	});
	const context = { yScale, width: 240 };
</script>

<svg>
	{#if typeof grid === 'function'}{@render grid({ context })}{/if}
	{#if typeof axis === 'function'}{@render axis({ context })}{/if}
</svg>
