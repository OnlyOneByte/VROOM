<script lang="ts">
	import { authStore } from '#lib/stores/auth.svelte.ts';
	import { goto, snapshot } from '$app/navigation';
	import { untrack } from 'svelte';
	import { resolve } from '$app/paths';
	import { paramRoutes } from '#lib/routes.ts';
	import { gotoDynamic } from '#lib/utils/navigation.ts';
	import { getVehicleDisplayName } from '#lib/utils/vehicle-helpers.ts';
	import {
		ChevronDown,
		ChevronUp,
		Building2,
		Ellipsis,
		Pencil,
		Plus,
		RefreshCw,
		Trash2,
		Upload
	} from '@lucide/svelte';
	import { Card, CardContent } from '#lib/components/ui/card/index.ts';
	import { Button } from '#lib/components/ui/button/index.ts';
	import * as Popover from '#lib/components/ui/popover/index.ts';
	import ConfirmDialog from '#lib/components/common/ConfirmDialog.svelte';
	import { Badge } from '#lib/components/ui/badge/index.ts';
	import InsuranceTermCard from './PolicyTermCard.svelte';
	import ExpirationAlert from './ExpirationAlert.svelte';
	import TermHistory from './TermHistory.svelte';
	import DocumentViewer from './DocumentViewer.svelte';
	import ClaimsSection from './ClaimsSection.svelte';
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import { getLatestTerm, isPolicyInForce, termPremiumShares } from '#lib/utils/insurance.ts';
	import { insuranceApi } from '#lib/services/insurance-api.ts';
	import { handleErrorWithNotification } from '#lib/utils/error-handling.ts';
	import type {
		InsurancePolicy,
		PremiumRecalculation,
		PremiumRecalculationView,
		Vehicle
	} from '#lib/types/index.ts';

	interface Props {
		policy: InsurancePolicy;
		vehicleNames?: string[];
		vehicles?: Vehicle[];
		onEdit: (_policy: InsurancePolicy) => void;
		onDelete?: (_policyId: string) => void;
		onRefresh: () => Promise<void>;
		readOnly?: boolean;
		level?: 3 | 4;
		returnTo?: string;
	}

	let {
		policy,
		vehicleNames = [],
		vehicles = [],
		onEdit,
		onRefresh,
		readOnly = false,
		level = 3,
		returnTo
	}: Props = $props();

	let childLevel: 4 | 5 = $derived(level === 3 ? 4 : 5);

	let expanded = $state(false);
	snapshot({
		id: untrack(() => `policy-card:${policy.id}`),
		capture: () => expanded,
		restore: wasExpanded => (expanded = wasExpanded)
	});
	let documentCount = $state<number | null>(null);
	let claimCount = $state<number | null>(null);
	let uploadOpen = $state(false);
	let menuOpen = $state(false);
	let confirmDeleteTerm = $state(false);
	let canDelete = $derived(!readOnly && authStore.user?.demo !== true);

	function fromMenu(action: () => void) {
		menuOpen = false;
		action();
	}
	let claimFormOpen = $state(false);
	let documentViewer = $state<ReturnType<typeof DocumentViewer>>();
	let claimsSection = $state<ReturnType<typeof ClaimsSection>>();
	let documentsError = $state<string | null>(null);
	let claimsError = $state<string | null>(null);

	let attachmentsErrorTitle = $derived(
		documentsError && claimsError
			? "Couldn't load the documents and claims"
			: documentsError
				? "Couldn't load the documents"
				: "Couldn't load the claims"
	);

	function retryAttachments() {
		return Promise.all([
			documentsError ? documentViewer?.reload() : undefined,
			claimsError ? claimsSection?.reload() : undefined
		]);
	}

	let attachmentSummary = $derived(
		[
			readOnly || documentCount === null ? null : plural(documentCount, 'document'),
			claimCount === null ? null : plural(claimCount, 'claim')
		]
			.filter(Boolean)
			.join(' · ')
	);

	function plural(n: number, noun: string): string {
		return `${n} ${noun}${n === 1 ? '' : 's'}`;
	}
	let latestTerm = $derived(getLatestTerm(policy.terms));
	let pastTerms = $derived(policy.terms.filter(t => t.id !== latestTerm?.id));
	let latestCoveredIds = $derived(
		(policy.termVehicleCoverage ?? [])
			.filter(tc => tc.termId === latestTerm?.id)
			.map(tc => tc.vehicleId)
	);
	function vehicleName(id: string): string {
		const v = vehicles.find(vh => vh.id === id);
		return v ? getVehicleDisplayName(v) : id;
	}
	let latestTermVehicleNames = $derived(
		latestCoveredIds.length === 0 || vehicles.length === 0
			? vehicleNames
			: latestCoveredIds.map(vehicleName)
	);
	let latestPremiumShares = $derived.by(() => {
		if (!latestTerm || vehicles.length === 0) return undefined;
		const result = termPremiumShares(latestTerm, latestCoveredIds);
		if (!result) return undefined;
		return {
			custom: result.custom,
			rows: result.shares.map(s => ({ name: vehicleName(s.vehicleId), amount: s.amount })),
			booked: result.booked,
			unassigned: result.unassigned
		};
	});

	function withReturn(params: Record<string, string>): string {
		const query = new URLSearchParams(returnTo ? { ...params, returnTo } : params).toString();
		return query ? `?${query}` : '';
	}

	function handleEditTerm(term: import('#lib/types/index.ts').InsuranceTerm) {
		const base = resolve(paramRoutes.insuranceTermEdit, { id: policy.id, termId: term.id });
		if (returnTo) gotoDynamic(`${base}${withReturn({})}`);
		else goto(base);
	}

	function handleRenew() {
		if (!latestTerm) return;
		const base = resolve(paramRoutes.insuranceTermNew, { id: policy.id });
		gotoDynamic(`${base}${withReturn({ renewFrom: latestTerm.id })}`);
	}

	async function handleDeleteTerm(term: import('#lib/types/index.ts').InsuranceTerm) {
		try {
			await insuranceApi.deleteTerm(policy.id, term.id);
			await onRefresh();
		} catch (error) {
			handleErrorWithNotification(error, "Couldn't delete the term");
		}
	}

	let recalculations = $state<PremiumRecalculation[]>([]);
	let recalculationLoad = 0;
	let mayHaveInflatedPremium = $derived(
		canDelete && policy.terms.some(t => (t.monthlyCost ?? 0) > 0 && !((t.totalCost ?? 0) > 0))
	);

	async function loadRecalculations(policyId: string) {
		const load = ++recalculationLoad;
		try {
			const found = await insuranceApi.getPremiumRecalculations(policyId);
			if (load === recalculationLoad) recalculations = found;
		} catch {
			if (load === recalculationLoad) recalculations = [];
		}
	}

	$effect(() => {
		const policyId = policy.id;
		if (mayHaveInflatedPremium) void loadRecalculations(policyId);
		else recalculations = [];
	});

	function recalculationFor(termId: string): PremiumRecalculationView | undefined {
		const found = recalculations.find(r => r.termId === termId);
		if (!found) return undefined;
		const archived = found.shares.some(s => vehicles.find(v => v.id === s.vehicleId)?.archivedAt);
		if (archived) return undefined;
		return {
			storedPremium: found.storedPremium,
			recalculatedPremium: found.recalculatedPremium,
			shares: found.shares.map(s => ({
				name: vehicleName(s.vehicleId),
				storedPremium: s.storedPremium,
				recalculatedPremium: s.recalculatedPremium
			}))
		};
	}

	async function handleRecalculate(termId: string) {
		const found = recalculations.find(r => r.termId === termId);
		if (!found) return;
		try {
			await insuranceApi.confirmPremiumRecalculation(policy.id, found);
		} catch (error) {
			handleErrorWithNotification(error, "Couldn't recalculate the premium");
			await loadRecalculations(policy.id);
			throw error;
		}
		await onRefresh();
		recalculations = recalculations.filter(r => r.termId !== termId);
	}
</script>

<Card class="py-0" data-in-force={isPolicyInForce(policy)}>
	<CardContent class="p-4">
		<div class="flex items-center justify-between gap-2">
			<div class="flex min-w-0 items-center gap-2.5">
				<Building2 class="h-5 w-5 shrink-0 text-muted-foreground" aria-hidden="true" />
				<div class="min-w-0">
					<svelte:element
						this={`h${level}`}
						class="truncate text-base font-semibold text-foreground"
					>
						{policy.company}
					</svelte:element>
					{#if latestTerm?.policyNumber}
						<p class="text-xs text-muted-foreground">
							Policy #{latestTerm.policyNumber}
						</p>
					{/if}
				</div>
			</div>
			<div class="flex items-center gap-2 shrink-0">
				{#if !policy.isActive}
					<Badge variant="secondary">Inactive</Badge>
				{/if}
				{#if latestTerm?.endDate}
					<ExpirationAlert latestTermEnd={latestTerm?.endDate} />
				{/if}
				{#if !readOnly}
					<Popover.Root bind:open={menuOpen}>
						<Popover.Trigger>
							{#snippet child({ props })}
								<Button
									{...props}
									variant="ghost"
									size="icon"
									class="size-10"
									title="Policy actions"
									aria-label="Policy actions"
								>
									<Ellipsis />
								</Button>
							{/snippet}
						</Popover.Trigger>
						<Popover.Content align="end" class="flex w-48 flex-col gap-1 p-1">
							<Button
								variant="ghost"
								class="h-10 w-full justify-start"
								onclick={() => fromMenu(() => onEdit(policy))}
							>
								<Pencil />
								Edit policy
							</Button>
							{#if latestTerm}
								{@const term = latestTerm}
								<Button
									variant="ghost"
									class="h-10 w-full justify-start"
									onclick={() => fromMenu(() => handleEditTerm(term))}
								>
									<Pencil />
									Edit term
								</Button>
								<Button
									variant="ghost"
									class="h-10 w-full justify-start"
									onclick={() => fromMenu(handleRenew)}
								>
									<RefreshCw />
									Renew
								</Button>
							{/if}
							<Button
								variant="ghost"
								class="h-10 w-full justify-start"
								onclick={() => fromMenu(() => (uploadOpen = true))}
							>
								<Upload />
								Upload document
							</Button>
							{#if latestTerm && canDelete}
								<Button
									variant="ghost"
									class="h-10 w-full justify-start"
									onclick={() => fromMenu(() => (confirmDeleteTerm = true))}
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

		{#if latestTerm}
			{@const current = latestTerm}
			<div class="mt-3">
				<InsuranceTermCard
					term={current}
					isCurrent={true}
					vehicleNames={latestTermVehicleNames}
					premiumShares={latestPremiumShares}
					recalculation={recalculationFor(current.id)}
					onRecalculate={canDelete ? () => handleRecalculate(current.id) : undefined}
				/>
			</div>
		{/if}

		{#if policy.notes}
			<div class="mt-3">
				<p class="text-xs font-medium text-muted-foreground mb-1">Notes</p>
				<p class="text-sm break-words whitespace-pre-line text-foreground">{policy.notes}</p>
			</div>
		{/if}

		{#if pastTerms.length > 0}
			<div class="mt-2">
				<Button
					variant="ghost"
					size="sm"
					class="h-10 text-muted-foreground"
					aria-expanded={expanded}
					onclick={() => (expanded = !expanded)}
				>
					{#if expanded}
						<ChevronUp />
						Hide history
					{:else}
						<ChevronDown />
						{pastTerms.length} past term{pastTerms.length !== 1 ? 's' : ''}
					{/if}
				</Button>
			</div>
		{/if}

		{#if expanded}
			<div class="mt-2 space-y-4">
				<TermHistory
					terms={pastTerms}
					policyId={policy.id}
					{vehicles}
					termVehicleCoverage={policy.termVehicleCoverage}
					{onRefresh}
					onDeleteTerm={readOnly || authStore.user?.demo === true ? undefined : handleDeleteTerm}
					onEditTerm={handleEditTerm}
					{readOnly}
					level={childLevel}
					{recalculationFor}
					onRecalculate={canDelete ? handleRecalculate : undefined}
				/>
			</div>
		{/if}

		<div class="mt-3 border-t border-border pt-3">
			<div class="flex flex-wrap items-center justify-between gap-2">
				<p class="text-xs text-muted-foreground" data-testid="policy-attachments">
					{attachmentSummary}
				</p>
				{#if !readOnly}
					<Button variant="outline" size="sm" class="h-10" onclick={() => (claimFormOpen = true)}>
						<Plus />
						File claim
					</Button>
				{/if}
			</div>

			{#if documentsError || claimsError}
				<div class="mt-3">
					<LoadErrorCard
						compact
						title={attachmentsErrorTitle}
						message={documentsError ?? claimsError ?? ''}
						onRetry={retryAttachments}
					/>
				</div>
			{/if}

			{#if !readOnly}
				<DocumentViewer
					bind:this={documentViewer}
					entityType="insurance_policy"
					entityId={policy.id}
					level={childLevel}
					compact
					bind:count={documentCount}
					bind:uploadOpen
					bind:loadError={documentsError}
					inlineError={false}
				/>
			{/if}
			<ClaimsSection
				bind:this={claimsSection}
				policyId={policy.id}
				{vehicles}
				coveredVehicleIds={policy.vehicleIds}
				{readOnly}
				level={childLevel}
				compact
				bind:count={claimCount}
				bind:formOpen={claimFormOpen}
				bind:loadError={claimsError}
				inlineError={false}
			/>
		</div>
	</CardContent>
</Card>

{#if latestTerm && canDelete}
	{@const term = latestTerm}
	<ConfirmDialog
		bind:open={confirmDeleteTerm}
		title="Delete term?"
		description="This term's auto-created premium expense(s) will also be permanently deleted. This cannot be undone."
		onConfirm={() => handleDeleteTerm(term)}
	/>
{/if}
