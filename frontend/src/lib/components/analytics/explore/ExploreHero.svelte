<script lang="ts">
	interface Props {
		value: string;
		text: string;
		dim: boolean;
	}

	let { value, text, dim }: Props = $props();
</script>

<div
	class="flex min-h-48 flex-col gap-2 transition-opacity md:min-h-28 md:flex-row md:items-center md:gap-5"
	class:opacity-60={dim}
	aria-live="polite"
>
	<p
		class="shrink-0 font-(family-name:--font-fig) text-6xl leading-none font-bold tabular-nums lg:text-7xl"
	>
		{value}
	</p>
	<p class="max-w-md min-w-0 text-base text-muted-foreground wrap-anywhere md:text-lg">
		{text}
	</p>
</div>
