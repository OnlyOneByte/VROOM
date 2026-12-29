<script lang="ts">
	import { onMount, tick } from 'svelte';
	import { resolve } from '$app/paths';
	import { page } from '$app/state';
	import { LoaderCircle, TriangleAlert } from '@lucide/svelte';
	import {
		Card,
		CardContent,
		CardDescription,
		CardHeader,
		CardTitle
	} from '#lib/components/ui/card/index.ts';
	import { Alert, AlertDescription } from '#lib/components/ui/alert/index.ts';
	import { Button } from '#lib/components/ui/button/index.ts';
	import Input from '#lib/components/ui/input/input.svelte';
	import { Label } from '#lib/components/ui/label/index.ts';
	import { Skeleton } from '#lib/components/ui/skeleton/index.ts';
	import ConfirmDialog from '#lib/components/common/ConfirmDialog.svelte';
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import {
		ACCOUNT_DELETION_CONFIRMATION,
		authApi,
		type AccountDeletionPreview,
		type SharedVehicleToResolve
	} from '#lib/services/auth-api.ts';
	import { shareApi } from '#lib/services/share-api.ts';
	import { transferApi } from '#lib/services/transfer-api.ts';
	import { vehicleApi } from '#lib/services/vehicle-api.ts';
	import { appStore } from '#lib/stores/app.svelte.ts';
	import { authStore } from '#lib/stores/auth.svelte.ts';
	import { ApiError, logLoadFailure, userFacingErrorMessage } from '#lib/utils/error-handling.ts';
	import { formatNumber } from '#lib/utils/formatters.ts';
	import { gotoWithQuery } from '#lib/utils/navigation.ts';
	import { replaceQuery } from '#lib/utils/url-state.ts';
	import { paramRoutes, routes } from '#lib/routes.ts';
	import {
		deleteCarConfirmation,
		describeSharedCar,
		markLookalikes,
		peopleAction,
		peopleLabel,
		sharedCarNote,
		type SharedCar
	} from './delete-account-copy.ts';

	type Step = 1 | 2 | 3;

	const STEP_PARAM = 'step';

	function openingStep(): Step {
		const asked = page.url.searchParams.get(STEP_PARAM);
		return asked === '2' || asked === '3' ? 2 : 1;
	}

	let step = $state<Step>(openingStep());
	let preview = $state<AccountDeletionPreview | null>(null);
	let cars = $state<SharedCar[]>([]);
	let loadError = $state<string | null>(null);
	let isLoading = $state(true);
	let typed = $state('');
	let scheduleError = $state<string | null>(null);
	let stillShared = $state(false);
	let carToDelete = $state<SharedCar | null>(null);
	let deleteCarOpen = $state(false);
	let confirmDeletionOpen = $state(false);
	let heading = $state<HTMLHeadingElement | null>(null);
	let stepArea = $state<HTMLDivElement | null>(null);

	const confirmed = $derived(typed === ACCOUNT_DELETION_CONFIRMATION);
	const sharedLeft = $derived(preview?.sharedVehicleCount ?? 0);
	const unlisted = $derived(preview ? sharedLeft - cars.length : 0);
	const canContinue = $derived(preview !== null && !isLoading);
	const counts = $derived(
		preview
			? [
					{ label: 'Vehicles', value: preview.removes.vehicles },
					{ label: 'Expenses', value: preview.removes.expenses },
					{ label: 'Photos', value: preview.removes.photos },
					{ label: 'Trips', value: preview.removes.trips },
					{ label: 'Insurance policies', value: preview.removes.insurancePolicies }
				]
			: []
	);
	const deleteCopy = $derived(carToDelete ? deleteCarConfirmation(carToDelete) : null);

	async function describeCars(shared: SharedVehicleToResolve[]): Promise<SharedCar[]> {
		if (shared.length === 0) return [];
		const [vehicles, transfers, shares] = await Promise.all([
			vehicleApi.getVehicles({ includeArchived: true }),
			transferApi.list(),
			Promise.all(shared.map(car => shareApi.listForVehicle(car.id)))
		]);
		return markLookalikes(
			shared.map((car, index) =>
				describeSharedCar(
					car,
					vehicles.find(vehicle => vehicle.id === car.id),
					shares[index] ?? [],
					transfers.offers.find(
						offer => offer.vehicleId === car.id && offer.direction === 'outgoing'
					)
				)
			)
		);
	}

	let latestLoad = 0;
	async function load() {
		const request = ++latestLoad;
		isLoading = true;
		try {
			const next = await authApi.getDeletionPreview();
			const described = await describeCars(next.sharedVehicles);
			if (request !== latestLoad) return;
			preview = next;
			cars = described;
			loadError = null;
			if (next.sharedVehicleCount === 0) stillShared = false;
		} catch (err) {
			if (request !== latestLoad) return;
			logLoadFailure(err, 'load what account deletion removes');
			preview = null;
			cars = [];
			loadError = userFacingErrorMessage(err);
		} finally {
			if (request === latestLoad) isLoading = false;
		}
	}

	onMount(load);

	function rememberStep(next: Step) {
		void replaceQuery({ [STEP_PARAM]: next === 1 ? null : String(next) }, page.url);
	}

	async function goTo(next: Step) {
		step = next;
		scheduleError = null;
		rememberStep(next);
		await tick();
		heading?.focus();
	}

	function focusWhatRemains() {
		const target =
			stepArea?.querySelector<HTMLElement>('[data-car-action]') ??
			stepArea?.querySelector<HTMLElement>('[data-continue]:not(:disabled)') ??
			heading;
		target?.focus();
	}

	async function checkAgain(event: MouseEvent) {
		if (isLoading) return;
		const trigger = event.currentTarget as HTMLElement;
		await load();
		await tick();
		if (!trigger.isConnected) focusWhatRemains();
	}

	function askToDeleteCar(car: SharedCar) {
		carToDelete = car;
		deleteCarOpen = true;
	}

	async function deleteCar() {
		const car = carToDelete;
		if (!car) return;
		try {
			await vehicleApi.deleteVehicle(car.id);
		} catch (err) {
			appStore.showError(`Couldn't delete ${car.label}. ${userFacingErrorMessage(err)}`);
			throw err;
		}
		appStore.removeVehicle(car.id);
		appStore.showSuccess(`${car.label} deleted`);
		await load();
	}

	function focusAfterCarDelete(event: Event) {
		if (cars.some(car => car.id === carToDelete?.id)) return;
		event.preventDefault();
		focusWhatRemains();
	}

	async function scheduleDeletion() {
		scheduleError = null;
		let dueAt: number;
		try {
			({ dueAt } = await authApi.scheduleDeletion());
		} catch (err) {
			if (err instanceof ApiError && err.code === 'SHARED_VEHICLES') {
				stillShared = true;
				step = 2;
				rememberStep(2);
				void load();
				return;
			}
			scheduleError = userFacingErrorMessage(err);
			return;
		}
		await authStore.logout({ keepUnsynced: true });
		await gotoWithQuery(resolve(routes.auth), { deletion_due: String(dueAt) });
	}

	function focusAfterScheduling(event: Event) {
		event.preventDefault();
		if (step === 3) document.getElementById('delete-account-confirm')?.focus();
		else heading?.focus();
	}
</script>

<div class="space-y-6" data-testid="delete-account-flow" bind:this={stepArea}>
	<p class="text-sm text-muted-foreground" data-testid="delete-account-step">Step {step} of 3</p>

	{#if step === 1}
		<h2 bind:this={heading} tabindex="-1" class="text-lg font-semibold outline-none">
			What gets deleted
		</h2>

		<Card variant="section" data-testid="delete-account-export">
			<CardHeader>
				<CardTitle level={3} class="text-base">Export your data first</CardTitle>
				<CardDescription>
					Once the account is gone, nothing can be recovered. Download a copy of everything before
					you go.
				</CardDescription>
			</CardHeader>
			<CardContent>
				<Button variant="outline" href="{resolve(routes.settingsData)}#export">
					Export everything
				</Button>
			</CardContent>
		</Card>

		<Card variant="section">
			<CardHeader>
				<CardTitle level={3} class="text-base">Deleted with your account</CardTitle>
			</CardHeader>
			<CardContent>
				{#if loadError}
					<LoadErrorCard
						compact
						title="Couldn't load what gets deleted"
						message={loadError}
						onRetry={load}
					/>
				{:else if !preview}
					<div class="space-y-2" aria-hidden="true" data-testid="delete-account-counts-loading">
						{#each Array.from({ length: 5 }, (_, i) => i) as i (i)}
							<Skeleton class="h-6 w-full" />
						{/each}
					</div>
				{:else}
					<dl class="divide-y" data-testid="delete-account-counts">
						{#each counts as count (count.label)}
							<div class="flex min-h-11 items-center justify-between gap-3 py-2">
								<dt class="text-sm">{count.label}</dt>
								<dd class="text-sm font-semibold tabular-nums">{formatNumber(count.value, 0)}</dd>
							</div>
						{/each}
					</dl>
				{/if}
			</CardContent>
		</Card>

		<div class="flex flex-wrap justify-end gap-2">
			<Button variant="outline" href={resolve(routes.settingsAccount)}>Cancel</Button>
			<Button data-continue disabled={!canContinue} onclick={() => goTo(2)}>Continue</Button>
		</div>
	{:else if step === 2}
		<h2 bind:this={heading} tabindex="-1" class="text-lg font-semibold outline-none">
			Your shared cars
		</h2>
		<p class="text-sm text-muted-foreground">
			The people you share a car with lose it when your account goes. Hand each one over to someone
			it's shared with, or delete it.
		</p>

		{#if stillShared && sharedLeft > 0}
			<Alert variant="destructive" data-testid="delete-account-still-shared">
				<TriangleAlert class="size-4" aria-hidden="true" />
				<AlertDescription>
					Some cars are still shared. Hand them over or delete them, then continue.
				</AlertDescription>
			</Alert>
		{/if}

		<Card variant="section">
			<CardContent>
				{#if loadError}
					<LoadErrorCard
						compact
						title="Couldn't load your shared cars"
						message={loadError}
						onRetry={load}
					/>
				{:else if !preview}
					<div class="space-y-2" aria-hidden="true" data-testid="delete-account-cars-loading">
						<Skeleton class="h-12 w-full" />
						<Skeleton class="h-12 w-full" />
					</div>
				{:else if sharedLeft === 0}
					<p class="text-sm text-muted-foreground" data-testid="delete-account-no-shared">
						None of your cars are shared.
					</p>
				{:else}
					<ul class="divide-y" data-testid="delete-account-shared-cars">
						{#each cars as car (car.id)}
							{@const note = sharedCarNote(car)}
							<li
								class="flex flex-wrap items-center justify-between gap-3 py-3"
								data-testid="delete-account-shared-car"
								data-status={car.status.kind}
							>
								<span class="min-w-0 flex-1 basis-48">
									<span class="block truncate text-sm font-medium">{car.name}</span>
									<span class="block text-sm text-muted-foreground">
										{car.detail ? `${car.detail} · ` : ''}Shared with {peopleLabel(car.people)}
									</span>
									{#if note}
										<span class="mt-1 block text-sm" data-testid="delete-account-car-note">
											{note}
										</span>
									{/if}
								</span>
								<span class="flex shrink-0 flex-wrap gap-2">
									{#if car.status.kind === 'archived'}
										<Button
											variant="outline"
											data-car-action
											href={resolve(paramRoutes.vehicle, { id: car.id })}
											aria-label="Open car page for {car.label}"
										>
											Open car
										</Button>
									{:else}
										<Button
											variant="outline"
											data-car-action
											href="{resolve(paramRoutes.vehicle, { id: car.id })}?tab=people"
											aria-label={peopleAction(car).label}
										>
											{peopleAction(car).text}
										</Button>
									{/if}
									{#if car.lookalike}
										<Button
											variant="outline"
											data-car-action
											href={resolve(paramRoutes.vehicle, { id: car.id })}
											aria-label="Open {car.label} to delete it"
										>
											Open the car to delete it
										</Button>
									{:else}
										<Button
											variant="outline"
											data-car-action
											onclick={() => askToDeleteCar(car)}
											aria-label="Delete {car.label}"
										>
											Delete
										</Button>
									{/if}
								</span>
							</li>
						{/each}
					</ul>
					{#if unlisted > 0}
						<p class="pt-2 text-sm text-muted-foreground">
							And {formatNumber(unlisted, 0)} more. They show here as you resolve these.
						</p>
					{/if}
					<p class="pt-3 text-sm text-muted-foreground">
						A hand-over finishes when they accept it in VROOM. Then the car is theirs and leaves
						this list. Come back here and check again.
					</p>
				{/if}
			</CardContent>
		</Card>

		<div class="flex flex-wrap justify-end gap-2">
			<Button variant="outline" onclick={() => goTo(1)}>Back</Button>
			{#if sharedLeft > 0}
				<Button
					variant="outline"
					aria-disabled={isLoading || undefined}
					aria-busy={isLoading || undefined}
					onclick={checkAgain}
				>
					{#if isLoading}
						<LoaderCircle class="size-4 animate-spin" aria-hidden="true" />
						Checking…
					{:else}
						Check again
					{/if}
				</Button>
			{/if}
			<Button data-continue disabled={!canContinue || sharedLeft > 0} onclick={() => goTo(3)}>
				Continue
			</Button>
		</div>
	{:else}
		<h2 bind:this={heading} tabindex="-1" class="text-lg font-semibold outline-none">
			Delete your account
		</h2>
		<div class="space-y-2 text-sm">
			<p>
				Your account and everything listed in step 1 are deleted in {preview?.graceDays} days. Every device
				you're signed in on is signed out now.
			</p>
			<p>To cancel, sign in again before then. The sign-in page shows the exact time.</p>
			<p class="text-muted-foreground">
				Changes this device hasn't synced yet stay on it, and sync if you sign in again in time.
			</p>
		</div>

		<form
			class="space-y-4"
			onsubmit={event => {
				event.preventDefault();
				if (confirmed) confirmDeletionOpen = true;
			}}
		>
			<div class="space-y-2">
				<Label for="delete-account-confirm">
					Type {ACCOUNT_DELETION_CONFIRMATION} to confirm
				</Label>
				<Input
					id="delete-account-confirm"
					bind:value={typed}
					autocomplete="off"
					autocapitalize="characters"
					spellcheck={false}
					aria-describedby={scheduleError ? 'delete-account-error' : undefined}
				/>
			</div>

			{#if scheduleError}
				<Alert variant="destructive" id="delete-account-error">
					<TriangleAlert class="size-4" aria-hidden="true" />
					<AlertDescription>{scheduleError}</AlertDescription>
				</Alert>
			{/if}

			<div class="flex flex-wrap justify-end gap-2">
				<Button variant="outline" onclick={() => goTo(2)}>Back</Button>
				<Button type="submit" disabled={!confirmed}>Delete my account</Button>
			</div>
		</form>
	{/if}
</div>

<ConfirmDialog
	bind:open={deleteCarOpen}
	title={deleteCopy?.title ?? ''}
	description={deleteCopy?.description ?? ''}
	confirmLabel="Delete car"
	onConfirm={deleteCar}
	onCloseAutoFocus={focusAfterCarDelete}
/>

<ConfirmDialog
	bind:open={confirmDeletionOpen}
	title="Delete your account?"
	description="Your account and everything listed in step 1 are deleted in {preview?.graceDays} days, and every device you're signed in on is signed out now. Sign in again before then to cancel."
	confirmLabel="Delete account"
	onConfirm={scheduleDeletion}
	onCloseAutoFocus={focusAfterScheduling}
/>
