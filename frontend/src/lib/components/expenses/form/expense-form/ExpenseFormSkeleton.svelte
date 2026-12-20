<script lang="ts">
	import type { Snippet } from 'svelte';
	import { amountPlaceholder, getCurrencySymbol } from '#lib/utils/formatters.ts';
	import { Skeleton } from '#lib/components/ui/skeleton/index.ts';

	interface Props {
		quick: boolean;
		header: Snippet;
	}

	let { quick, header }: Props = $props();
</script>

{#if quick}
	<div
		class="mx-auto max-w-[34rem] space-y-2 sm:space-y-6"
		aria-busy="true"
		data-testid="expense-form-skeleton"
	>
		{@render header()}
		<p
			class="flex items-start justify-center gap-1 border-b-2 border-transparent font-(family-name:--font-fig) leading-none font-bold text-muted-foreground"
			aria-hidden="true"
		>
			<span class="invisible mt-1.5 text-3xl sm:mt-2 sm:text-5xl" data-testid="loading-currency">
				{getCurrencySymbol()}
			</span>
			<span class="text-7xl tabular-nums sm:text-8xl">{amountPlaceholder()}</span>
		</p>
		<div class="space-y-4 sm:space-y-6">
			<Skeleton class="mx-auto h-10 w-64 rounded-full" />
			<Skeleton class="mx-auto h-24 w-full max-w-md" />
			<Skeleton class="h-16 w-full" />
		</div>
	</div>
{:else}
	<div class="space-y-6" aria-busy="true" data-testid="expense-form-skeleton">
		{@render header()}
		<div class="space-y-6 rounded-lg border bg-card p-6">
			<Skeleton class="h-10 w-full sm:h-9" />
			<div class="space-y-2">
				<Skeleton class="h-4 w-20" />
				<Skeleton class="h-10 w-full" />
			</div>
			<div class="space-y-2">
				<Skeleton class="h-4 w-24" />
				<div class="grid grid-cols-2 gap-3 sm:grid-cols-3">
					{#each Array(6) as _, i (i)}
						<Skeleton class="h-28 w-full" />
					{/each}
				</div>
			</div>
		</div>
	</div>
{/if}
