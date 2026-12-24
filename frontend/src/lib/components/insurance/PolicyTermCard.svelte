<script lang="ts">
	import { Ellipsis, Pencil, Trash2 } from '@lucide/svelte';
	import * as Popover from '#lib/components/ui/popover/index.ts';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { Badge } from '#lib/components/ui/badge/index.ts';
	import ConfirmDialog from '#lib/components/common/ConfirmDialog.svelte';
	import PremiumRecalculationNotice from './PremiumRecalculationNotice.svelte';
	import { formatCurrency, formatDate } from '#lib/utils/formatters.ts';
	import {
		BOOKED_SO_FAR_LABEL,
		hasTermEnded,
		termFigures,
		UNASSIGNED_PREMIUM_LABEL
	} from '#lib/utils/insurance.ts';
	import type { InsuranceTerm } from '#lib/types/index.ts';

	interface Props {
		term: InsuranceTerm;
		isCurrent?: boolean;
		vehicleNames?: string[];
		premiumShares?: {
			custom: boolean;
			rows: { name: string; amount: number }[];
			booked?: boolean;
			unassigned?: number;
		};
		onEdit?: (_term: InsuranceTerm) => void;
		onDelete?: (_term: InsuranceTerm) => void;
		policyId?: string;
		onReviewPremium?: (_term: InsuranceTerm, _recalculated: number) => void;
	}

	let {
		term,
		isCurrent = false,
		vehicleNames = [],
		premiumShares,
		onEdit,
		onDelete,
		policyId,
		onReviewPremium
	}: Props = $props();

	let confirmOpen = $state(false);
	let menuOpen = $state(false);
	let ended = $derived(hasTermEnded(term));
	let figures = $derived(termFigures(term));
	const figure =
		'font-(family-name:--font-fig) text-lg leading-tight font-semibold break-words text-foreground tabular-nums';
	let splitKind = $derived(premiumShares?.custom ? 'custom split' : 'split evenly');
	let sharesHeading = $derived(premiumShares?.booked ? BOOKED_SO_FAR_LABEL : 'Premium per vehicle');
	let termLabel = $derived(isCurrent ? (ended ? 'Latest term' : 'Current term') : 'Past term');
</script>

<div class={isCurrent ? 'space-y-3' : 'space-y-2 border-t border-border pt-3'}>
	<div class="flex items-center justify-between">
		<Badge variant="secondary" class="text-xs">
			{termLabel}
		</Badge>
		<div class="flex items-center gap-2">
			{#if onEdit || onDelete}
				<Popover.Root bind:open={menuOpen}>
					<Popover.Trigger>
						{#snippet child({ props })}
							<Button
								{...props}
								variant="ghost"
								size="icon"
								class="size-10"
								title="Term actions"
								aria-label="Term actions"
							>
								<Ellipsis />
							</Button>
						{/snippet}
					</Popover.Trigger>
					<Popover.Content align="end" class="flex w-44 flex-col gap-1 p-1">
						{#if onEdit}
							<Button
								variant="ghost"
								class="h-10 w-full justify-start"
								onclick={() => {
									menuOpen = false;
									onEdit(term);
								}}
							>
								<Pencil />
								Edit term
							</Button>
						{/if}
						{#if onDelete}
							<Button
								variant="ghost"
								class="h-10 w-full justify-start"
								onclick={() => {
									menuOpen = false;
									confirmOpen = true;
								}}
							>
								<Trash2 />
								Delete term
							</Button>
						{/if}
					</Popover.Content>
				</Popover.Root>
			{/if}
		</div>
	</div>

	<dl
		class={isCurrent
			? 'grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-3 sm:gap-x-6'
			: 'grid grid-cols-[auto_1fr] gap-x-6 gap-y-1.5 text-xs'}
	>
		{#if isCurrent}
			<div>
				<dt class="text-xs text-muted-foreground">{ended ? 'Ended' : 'Expires'}</dt>
				<dd class={figure}>{formatDate(term.endDate)}</dd>
			</div>
			{#if figures.total != null}
				<div>
					<dt class="text-xs text-muted-foreground">Total cost</dt>
					<dd class={figure}>{formatCurrency(figures.total)}</dd>
				</div>
			{/if}
			{#if figures.monthly != null}
				<div>
					<dt class="text-xs text-muted-foreground">Monthly</dt>
					<dd class={figure}>{formatCurrency(figures.monthly)}</dd>
				</div>
			{/if}
			{#if premiumShares}
				<div class="col-span-full">
					<dt class="text-xs text-muted-foreground">
						{sharesHeading} · {splitKind}
					</dt>
					<dd class="space-y-1 pt-1">
						<ul class="space-y-1">
							{#each premiumShares.rows as row, i (i)}
								<li class="flex items-baseline justify-between gap-3 text-sm">
									<span class="min-w-0 break-words font-medium text-foreground">{row.name}</span>
									<span class="shrink-0 font-semibold text-foreground tabular-nums">
										{formatCurrency(row.amount)}
									</span>
								</li>
							{/each}
							{#if premiumShares.unassigned !== undefined}
								<li class="flex items-baseline justify-between gap-3 text-sm">
									<span class="min-w-0 break-words text-muted-foreground">
										{UNASSIGNED_PREMIUM_LABEL}
									</span>
									<span class="shrink-0 font-semibold text-foreground tabular-nums">
										{formatCurrency(premiumShares.unassigned)}
									</span>
								</li>
							{/if}
						</ul>
						{#if onEdit}
							<Button variant="ghost" class="-ml-3 h-10" onclick={() => onEdit(term)}>
								<Pencil />
								Change split
							</Button>
						{/if}
					</dd>
				</div>
			{:else if vehicleNames.length > 0}
				<div class="col-span-full">
					<dt class="text-xs text-muted-foreground">Vehicles</dt>
					<dd class="text-sm font-medium break-words text-foreground">
						{vehicleNames.join(', ')}
					</dd>
				</div>
			{/if}
		{:else}
			<dt class="text-muted-foreground">Start</dt>
			<dd class="font-medium text-foreground">{formatDate(term.startDate)}</dd>
			<dt class="text-muted-foreground">End</dt>
			<dd class="font-medium text-foreground">{formatDate(term.endDate)}</dd>
			{#if figures.total != null}
				<dt class="text-muted-foreground">Total cost</dt>
				<dd class="font-semibold text-foreground tabular-nums">
					{formatCurrency(figures.total)}
				</dd>
			{/if}
			{#if figures.monthly != null}
				<dt class="text-muted-foreground">Monthly</dt>
				<dd class="font-medium text-foreground tabular-nums">
					{formatCurrency(figures.monthly)}
				</dd>
			{/if}
			{#if vehicleNames.length > 0}
				<dt class="text-muted-foreground">Vehicles</dt>
				<dd class="font-medium break-words text-foreground">{vehicleNames.join(', ')}</dd>
			{/if}
		{/if}
	</dl>

	{#if policyId && onReviewPremium}
		<PremiumRecalculationNotice
			{policyId}
			{term}
			onReview={recalculated => onReviewPremium(term, recalculated)}
		/>
	{/if}

	{#if term.coverageDescription}
		<p class="text-xs text-muted-foreground line-clamp-2">
			{term.coverageDescription}
		</p>
	{/if}
</div>

<ConfirmDialog
	bind:open={confirmOpen}
	title="Delete term?"
	description="This term's auto-created premium expense(s) will also be permanently deleted. This cannot be undone."
	onConfirm={() => onDelete?.(term)}
/>
