<script lang="ts">
	import * as Select from '#lib/components/ui/select/index.ts';
	import { CircleAlert } from '@lucide/svelte';
	import type { ExpenseCategory } from '#lib/types/index.ts';
	import { categoryLabels } from '#lib/utils/expense-helpers.ts';
	import { m } from '#lib/paraglide/messages.js';

	interface Props {
		unmappedCategories: string[];
		categoryRemap: Record<string, ExpenseCategory>;
		onRemap: (_word: string, _category: ExpenseCategory) => void;
	}

	let { unmappedCategories, categoryRemap, onRemap }: Props = $props();

	const SLOT = '\u0001';
	const CATEGORY_OPTIONS = $derived(Object.entries(categoryLabels) as [ExpenseCategory, string][]);
	const misc = $derived(categoryLabels.misc);
	const noteParts = $derived(m.expi_remap_note({ misc: SLOT }).split(SLOT));

	let mappedCount = $derived(unmappedCategories.filter(word => categoryRemap[word]).length);
</script>

{#if unmappedCategories.length > 0}
	<div class="space-y-3 rounded-lg border border-chart-4/40 bg-chart-4/5 p-4">
		<div class="flex items-center gap-2 text-sm font-medium text-foreground">
			<CircleAlert class="h-4 w-4 text-chart-4" />
			{m.expi_unrecognized()}
			<span
				class="ml-auto shrink-0 whitespace-nowrap text-xs font-normal text-muted-foreground"
				data-testid="remap-count"
			>
				{m.expi_mapped_count({ mapped: mappedCount, total: unmappedCategories.length })}
			</span>
		</div>
		<p class="text-xs text-muted-foreground">
			{noteParts[0]}<span class="text-foreground">{misc}</span>{noteParts[1]}
		</p>
		<div class="space-y-2">
			{#each unmappedCategories as word (word)}
				<div class="flex items-center gap-2">
					<span class="w-28 shrink-0 truncate text-xs text-foreground" title={word}>{word}</span>
					<Select.Root
						type="single"
						value={categoryRemap[word] ?? ''}
						onValueChange={v => onRemap(word, v as ExpenseCategory)}
					>
						<Select.Trigger
							aria-label={m.expi_category_for({ word })}
							class="h-8 flex-1 text-xs"
							data-testid="remap-category-{word}"
						>
							{categoryRemap[word] ? categoryLabels[categoryRemap[word]] : m.expi_map_to({ misc })}
						</Select.Trigger>
						<Select.Content>
							{#each CATEGORY_OPTIONS as [value, label] (value)}
								<Select.Item {value} {label}>{label}</Select.Item>
							{/each}
						</Select.Content>
					</Select.Root>
				</div>
			{/each}
		</div>
	</div>
{/if}
