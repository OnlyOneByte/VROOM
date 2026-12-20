<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import { RadioGroup as RadioGroupPrimitive } from 'bits-ui';
	import {
		EXPENSE_CATEGORIES,
		EXPENSE_CATEGORY_INFO,
		categoryShortLabel
	} from '#lib/constants/expense-categories.ts';
	import { categoryDescription } from '#lib/constants/expense-category-descriptions.ts';
	import type { VehicleType } from '#lib/types/vehicle.ts';
	import { Label } from '#lib/components/ui/label/index.ts';
	import { RadioGroup } from '#lib/components/ui/radio-group/index.ts';
	import * as Select from '#lib/components/ui/select/index.ts';
	import { FormFieldError } from '#lib/components/ui/form-field/index.ts';
	import { getCategoryIcon } from '#lib/utils/expense-helpers.ts';

	interface Props {
		value: string;
		error?: string;
		touched?: boolean;
		disabledValues?: readonly string[];
		quick?: boolean;
		select?: boolean;
		vehicleType?: VehicleType | undefined;
		onSelect: (_value: string) => void;
	}

	let {
		value,
		error,
		touched = false,
		disabledValues = [],
		quick = false,
		select = false,
		vehicleType,
		onSelect
	}: Props = $props();

	let showError = $derived(touched && !!error);

	let categories = $derived(
		EXPENSE_CATEGORIES.map(value => ({
			value,
			...EXPENSE_CATEGORY_INFO[value],
			description: categoryDescription(value),
			shortLabel: categoryShortLabel(value, vehicleType)
		}))
	);
</script>

{#if select}
	{@const selected = categories.find(c => c.value === value)}
	<div class="min-w-0 space-y-2">
		<Label id="category-label" for="category">{m.expf_category_required()}</Label>
		<Select.Root
			type="single"
			{value}
			onValueChange={next => {
				if (next && next !== value) onSelect(next);
			}}
		>
			<Select.Trigger
				id="category"
				class="w-full"
				aria-labelledby="category-label category"
				aria-invalid={showError ? 'true' : undefined}
				aria-describedby={showError ? 'category-error' : undefined}
			>
				<span class="truncate">{selected?.shortLabel ?? m.expf_select_category()}</span>
			</Select.Trigger>
			<Select.Content>
				{#each categories as category (category.value)}
					<Select.Item
						value={category.value}
						label={category.shortLabel}
						disabled={disabledValues.includes(category.value)}
					>
						{category.shortLabel}
						<span class="sr-only">: {category.description}</span>
					</Select.Item>
				{/each}
			</Select.Content>
		</Select.Root>
		{#if showError}
			<FormFieldError id="category-error">{error}</FormFieldError>
		{/if}
	</div>
{:else}
	<div class="space-y-2">
		<Label id="category-label">{m.expf_category_required()}</Label>
		<RadioGroup
			{value}
			onValueChange={next => {
				if (next && next !== value) onSelect(next);
			}}
			orientation="horizontal"
			class="flex flex-wrap gap-2 rounded-lg outline-none focus-visible:ring-[3px] focus-visible:ring-ring focus-visible:ring-offset-2 ring-offset-background"
			tabindex={-1}
			aria-labelledby="category-label"
			aria-invalid={showError ? 'true' : undefined}
			aria-describedby={showError ? 'category-error' : undefined}
		>
			{#each categories as category (category.value)}
				{@const checked = value === category.value}
				{@const Icon = getCategoryIcon(category.value)}
				<RadioGroupPrimitive.Item
					value={category.value}
					disabled={disabledValues.includes(category.value)}
					aria-describedby="category-{category.value}-description"
					class="inline-flex h-10 items-center gap-1.5 rounded-full border px-3.5 text-sm font-medium whitespace-nowrap outline-none transition-colors focus-visible:ring-[3px] focus-visible:ring-ring disabled:cursor-not-allowed {disabledValues.includes(
						category.value
					)
						? 'opacity-50'
						: ''} {quick ? 'sm:h-11' : ''} {checked
						? 'border-accent-ink bg-accent-fill/15 text-foreground ring-1 ring-accent-ink'
						: 'border-input bg-background text-foreground hover:bg-accent hover:text-accent-foreground'} {showError
						? 'border-destructive'
						: ''}"
				>
					<Icon class="size-4 shrink-0" aria-hidden="true" />
					{category.shortLabel}
				</RadioGroupPrimitive.Item>
			{/each}
		</RadioGroup>
		<div hidden>
			{#each categories as category (category.value)}
				<span id="category-{category.value}-description">{category.description}</span>
			{/each}
		</div>
		{#if showError}
			<FormFieldError id="category-error">{error}</FormFieldError>
		{/if}
	</div>
{/if}
