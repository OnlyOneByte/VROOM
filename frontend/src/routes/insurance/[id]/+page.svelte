<script lang="ts">
	import { resolve } from '$app/paths';
	import { page } from '$app/state';
	import { onDestroy, untrack } from 'svelte';
	import { cachedReads } from '#lib/stores/offline.svelte.ts';
	import CachedDataNotice from '#lib/components/sync/CachedDataNotice.svelte';
	import { ArrowLeft, Phone, ShieldCheck } from '@lucide/svelte';
	import { Alert, AlertDescription, AlertTitle } from '#lib/components/ui/alert/index.ts';
	import { coverageValue } from '#lib/utils/insurance-coverage.ts';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { Skeleton } from '#lib/components/ui/skeleton/index.ts';
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import PageHeader from '#lib/components/common/page-header.svelte';
	import CoverageTable from '#lib/components/insurance/CoverageTable.svelte';
	import PolicyCard from '#lib/components/insurance/PolicyCard.svelte';
	import { paramRoutes, routes } from '#lib/routes.ts';
	import { insuranceApi } from '#lib/services/insurance-api.ts';
	import { vehicleApi } from '#lib/services/vehicle-api.ts';
	import {
		handleErrorWithNotification,
		logLoadFailure,
		userFacingErrorMessage
	} from '#lib/utils/error-handling.ts';
	import { telHref } from '#lib/utils/phone.ts';
	import { getLatestTerm } from '#lib/utils/insurance.ts';
	import { gotoDynamic } from '#lib/utils/navigation.ts';
	import { getVehicleDisplayName } from '#lib/utils/vehicle-helpers.ts';
	import type { InsurancePolicy, Vehicle } from '#lib/types/index.ts';

	let policyId = $derived(page.params.id ?? '');
	let policy = $state<InsurancePolicy | null>(null);
	let vehicles = $state<Vehicle[]>([]);
	let isLoading = $state(true);
	let error = $state<string | null>(null);

	let cachedSince = $derived(isLoading || error ? null : cachedReads.since);
	onDestroy(cachedReads.show());

	let latestTerm = $derived(policy ? getLatestTerm(policy.terms) : null);
	let vehicleNames = $derived(
		policy
			? policy.vehicleIds.map(id => {
					const vehicle = vehicles.find(v => v.id === id);
					return vehicle ? getVehicleDisplayName(vehicle) : id;
				})
			: []
	);
	let contacts = $derived(
		policy
			? [
					{ label: 'Claims', phone: policy.claimsPhone },
					{ label: 'Roadside', phone: policy.roadsidePhone },
					{
						label: policy.agentName ? `Agent · ${policy.agentName}` : 'Agent',
						phone: policy.agentPhone
					}
				]
					.map(c => ({ label: c.label, href: telHref(c.phone) }))
					.filter((c): c is { label: string; href: string } => c.href !== null)
			: []
	);
	let carriedOver = $derived(latestTerm?.coverages?.filter(c => c.fromBefore) ?? []);
	let confirming = $state(false);

	async function confirmCarriedOver() {
		if (!policy) return;
		const id = policy.id;
		confirming = true;
		try {
			const confirmed = await insuranceApi.confirmCarriedOverCoverages(id);
			if (policyId === id) policy = confirmed;
		} catch (err) {
			handleErrorWithNotification(err, "Couldn't confirm the coverage");
		} finally {
			confirming = false;
		}
	}

	function editLatestTerm() {
		if (!latestTerm) return;
		const edit = resolve(paramRoutes.insuranceTermEdit, { id: policyId, termId: latestTerm.id });
		gotoDynamic(`${edit}?returnTo=${encodeURIComponent(returnTo)}`);
	}

	function vehicleName(id: string): string {
		const vehicle = vehicles.find(v => v.id === id);
		return vehicle ? getVehicleDisplayName(vehicle) : id;
	}

	$effect(() => {
		if (policyId) untrack(loadData);
	});

	async function loadData() {
		const id = policyId;
		isLoading = true;
		error = null;
		cachedReads.reset();
		try {
			const [policyData, vehiclesData] = await Promise.all([
				insuranceApi.getPolicy(id),
				vehicleApi.getVehicles()
			]);
			if (id !== policyId) return;
			policy = policyData;
			vehicles = vehiclesData;
		} catch (err) {
			if (id !== policyId) return;
			error = userFacingErrorMessage(err);
			logLoadFailure(err, "Couldn't load the policy");
		} finally {
			if (id === policyId) isLoading = false;
		}
	}

	let returnTo = $derived(resolve(paramRoutes.insurancePolicy, { id: policyId }));

	function handleEdit(p: InsurancePolicy) {
		const edit = resolve(paramRoutes.insurancePolicyEdit, { id: p.id });
		gotoDynamic(`${edit}?returnTo=${encodeURIComponent(returnTo)}`);
	}
</script>

<svelte:head>
	<title>{policy?.company ?? 'Insurance policy'} - VROOM Car Tracker</title>
	<meta name="description" content="Coverage, costs and documents for an insurance policy" />
</svelte:head>

<div class="mx-auto max-w-5xl space-y-6">
	<PageHeader variant="display" title={policy?.company ?? 'Insurance policy'}>
		{#snippet back()}
			<Button
				variant="outline"
				size="icon-lg"
				class="shrink-0 rounded-full"
				aria-label="Back to insurance"
				href={resolve(routes.insurance)}
			>
				<ArrowLeft class="size-5" />
			</Button>
		{/snippet}
	</PageHeader>

	{#if cachedSince !== null}
		<CachedDataNotice savedAt={cachedSince} onRetry={loadData} />
	{/if}

	{#if isLoading}
		<div class="space-y-3" aria-hidden="true">
			<Skeleton class="h-12 w-full" />
			<Skeleton class="h-48 w-full" />
		</div>
	{:else if error || !policy}
		<LoadErrorCard title="Couldn't load the policy" message={error ?? ''} onRetry={loadData} />
	{:else}
		{#if contacts.length > 0}
			<nav aria-label="Call" class="flex flex-wrap gap-2">
				{#each contacts as contact (contact.label)}
					<Button variant="outline" class="h-11" href={contact.href}>
						<Phone />
						{contact.label}
					</Button>
				{/each}
			</nav>
		{/if}

		{#if carriedOver.length > 0}
			<Alert role="note">
				<ShieldCheck aria-hidden="true" />
				<AlertTitle class="line-clamp-none">Check the coverage we carried over</AlertTitle>
				<AlertDescription class="text-foreground!">
					<p>
						Your earlier entry came across as {carriedOver.map(c => coverageValue(c)).join(' · ')}.
						Confirm it if it's right, or edit the term to change it.
					</p>
					<div class="mt-2 flex flex-wrap gap-2">
						<Button class="h-10" disabled={confirming} onclick={confirmCarriedOver}>
							{confirming ? 'Confirming…' : 'Looks right'}
						</Button>
						<Button class="h-10" variant="outline" onclick={editLatestTerm}>Edit term</Button>
					</div>
				</AlertDescription>
			</Alert>
		{/if}

		<section aria-labelledby="policy-details-heading">
			<h2 id="policy-details-heading" class="sr-only">Policy details</h2>
			<PolicyCard
				{policy}
				{vehicles}
				{vehicleNames}
				level={3}
				{returnTo}
				onEdit={handleEdit}
				onRefresh={loadData}
			/>
		</section>

		{#if latestTerm}
			<CoverageTable term={latestTerm} {vehicleName} level={2} />
		{/if}
	{/if}
</div>
