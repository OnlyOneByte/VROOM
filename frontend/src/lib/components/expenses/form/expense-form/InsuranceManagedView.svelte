<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import { ArrowLeft, Shield, Trash2 } from '@lucide/svelte';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { categoryLabels } from '#lib/utils/expense-helpers.ts';
	import { formatCurrency, formatDate, dateOnlyToISO } from '#lib/utils/formatters.ts';
	import ExpensePhotoSection from '../ExpensePhotoSection.svelte';
	import ExpenseFormHeader from './ExpenseFormHeader.svelte';
	import { authStore } from '#lib/stores/auth.svelte.ts';

	interface Props {
		category: string;
		amount: string;
		currency?: string | undefined;
		date: string;
		description: string;
		tags: string[];
		photoEntityId: string | null;
		isDeleting: boolean;
		onBack: () => void;
		onForceDelete?: () => void;
	}

	let {
		category,
		amount,
		currency,
		date,
		description,
		tags,
		photoEntityId,
		isDeleting,
		onBack,
		onForceDelete
	}: Props = $props();
</script>

<div class="space-y-6">
	<ExpenseFormHeader title={m.expf_insurance_title()} {onBack}>
		{#snippet subtitle()}{m.expf_insurance_subtitle()}{/snippet}
	</ExpenseFormHeader>

	<div class="flex items-start gap-3 rounded-lg border border-border bg-muted/50 p-4">
		<Shield class="mt-0.5 h-5 w-5 shrink-0 text-chart-3" />
		<div class="min-w-0 flex-1">
			<p class="text-sm font-medium text-foreground">{m.expf_insurance_managed()}</p>
			<p class="mt-1 text-xs text-muted-foreground">
				{m.expf_insurance_managed_body()}
			</p>
		</div>
	</div>

	<div class="rounded-lg border bg-card p-6 space-y-4">
		<div class="grid grid-cols-2 gap-4 text-sm">
			<div>
				<p class="text-muted-foreground">{m.exp_category()}</p>
				<p class="font-medium text-foreground">
					{categoryLabels[category as keyof typeof categoryLabels] ?? category}
				</p>
			</div>
			<div>
				<p class="text-muted-foreground">{m.expf_total_amount()}</p>
				<p class="font-medium text-foreground">
					{formatCurrency(parseFloat(amount) || 0, currency)}
				</p>
			</div>
			<div>
				<p class="text-muted-foreground">{m.expf_date()}</p>
				<p class="font-medium text-foreground">
					{formatDate(dateOnlyToISO(date))}
				</p>
			</div>
			{#if description}
				<div>
					<p class="text-muted-foreground">{m.expf_description()}</p>
					<p class="font-medium text-foreground">{description}</p>
				</div>
			{/if}
		</div>
		{#if tags.length > 0}
			<div>
				<p class="text-sm text-muted-foreground">{m.exp_tags()}</p>
				<div class="mt-1 flex flex-wrap gap-1">
					{#each tags as tag (tag)}
						<span class="rounded-full bg-muted px-2 py-0.5 text-xs text-foreground">{tag}</span>
					{/each}
				</div>
			</div>
		{/if}
	</div>

	{#if photoEntityId !== null}
		<div class="rounded-lg border bg-card p-6">
			<ExpensePhotoSection entityType="expense" entityId={photoEntityId} />
		</div>
	{/if}

	<div class="flex justify-center gap-3">
		<Button variant="outline" class="h-10" onclick={onBack}>
			<ArrowLeft class="mr-2 h-4 w-4" />
			{m.expf_back_to({ label: m.exp_title() })}
		</Button>
		{#if onForceDelete}
			<Button
				variant="outline"
				class="h-10"
				onclick={onForceDelete}
				disabled={isDeleting || authStore.user?.demo === true}
			>
				<Trash2 class="mr-2 h-4 w-4 text-destructive" />
				{m.expf_force_delete()}
			</Button>
		{/if}
	</div>
</div>
