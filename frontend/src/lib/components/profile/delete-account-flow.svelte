<script lang="ts">
	import { onMount, tick } from 'svelte';
	import { toast } from 'svelte-sonner';
	import { goto } from '$app/navigation';
	import { resolve } from '$app/paths';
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
	import { vehicleApi } from '#lib/services/vehicle-api.ts';
	import { appStore } from '#lib/stores/app.svelte.ts';
	import { authStore } from '#lib/stores/auth.svelte.ts';
	import { ApiError, logLoadFailure, userFacingErrorMessage } from '#lib/utils/error-handling.ts';
	import { formatDate, formatNumber } from '#lib/utils/formatters.ts';
	import { paramRoutes, routes } from '#lib/routes.ts';
	import { deleteCarConfirmation, peopleLabel } from './delete-account-copy.ts';

	type Step = 1 | 2 | 3;

	let step = $state<Step>(1);
	let preview = $state<AccountDeletionPreview | null>(null);
	let loadError = $state<string | null>(null);
	let isLoading = $state(true);
	let typed = $state('');
	let scheduling = $state(false);
	let scheduleError = $state<string | null>(null);
	let stillShared = $state(false);
	let carToDelete = $state<SharedVehicleToResolve | null>(null);
	let deleteCarOpen = $state(false);
	let heading = $state<HTMLHeadingElement | null>(null);

	const confirmed = $derived(typed === ACCOUNT_DELETION_CONFIRMATION);
	const sharedLeft = $derived(preview?.sharedVehicleCount ?? 0);
	const unlisted = $derived(preview ? sharedLeft - preview.sharedVehicles.length : 0);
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

	async function load() {
		try {
			preview = await authApi.getDeletionPreview();
			loadError = null;
		} catch (err) {
			logLoadFailure(err, 'load what account deletion removes');
			loadError = userFacingErrorMessage(err);
		} finally {
			isLoading = false;
		}
	}

	onMount(load);

	async function goTo(next: Step) {
		step = next;
		scheduleError = null;
		await tick();
		heading?.focus();
	}

	function askToDeleteCar(car: SharedVehicleToResolve) {
		carToDelete = car;
		deleteCarOpen = true;
	}

	async function deleteCar() {
		const car = carToDelete;
		if (!car) return;
		try {
			await vehicleApi.deleteVehicle(car.id);
		} catch (err) {
			appStore.showError(`Couldn't delete ${car.name}. ${userFacingErrorMessage(err)}`);
			throw err;
		}
		appStore.removeVehicle(car.id);
		appStore.showSuccess(`${car.name} deleted`);
		stillShared = false;
		await load();
	}

	async function scheduleDeletion() {
		if (!confirmed || scheduling) return;
		scheduling = true;
		scheduleError = null;
		try {
			const scheduled = await authApi.scheduleDeletion();
			await authStore.logout({ keepUnsynced: true });
			toast.success(
				`Your account will be deleted on ${formatDate(new Date(scheduled.dueAt * 1000))}. Sign in before then to cancel.`
			);
			await goto(resolve(routes.auth));
		} catch (err) {
			if (err instanceof ApiError && err.code === 'SHARED_VEHICLES') {
				stillShared = true;
				await load();
				await goTo(2);
				return;
			}
			scheduleError = userFacingErrorMessage(err);
		} finally {
			scheduling = false;
		}
	}
</script>

<div class="space-y-6" data-testid="delete-account-flow">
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
				{:else if isLoading}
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
			<Button disabled={!preview} onclick={() => goTo(2)}>Continue</Button>
		</div>
	{:else if step === 2}
		<h2 bind:this={heading} tabindex="-1" class="text-lg font-semibold outline-none">
			Your shared cars
		</h2>
		<p class="text-sm text-muted-foreground">
			The people you share a car with lose it when your account goes. Hand each one over to someone
			it's shared with, or delete it.
		</p>

		{#if stillShared}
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
				{:else if sharedLeft === 0}
					<p class="text-sm text-muted-foreground" data-testid="delete-account-no-shared">
						None of your cars are shared.
					</p>
				{:else if preview}
					<ul class="divide-y" data-testid="delete-account-shared-cars">
						{#each preview.sharedVehicles as car (car.id)}
							<li
								class="flex flex-wrap items-center justify-between gap-3 py-3"
								data-testid="delete-account-shared-car"
							>
								<span class="min-w-0">
									<span class="block truncate text-sm font-medium">{car.name}</span>
									<span class="block text-sm text-muted-foreground">
										Shared with {peopleLabel(car.people)}
									</span>
								</span>
								<span class="flex shrink-0 gap-2">
									<Button
										variant="outline"
										href="{resolve(paramRoutes.vehicle, { id: car.id })}?tab=people"
										aria-label="Hand over {car.name}"
									>
										Hand over
									</Button>
									<Button
										variant="outline"
										onclick={() => askToDeleteCar(car)}
										aria-label="Delete {car.name}"
									>
										Delete
									</Button>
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
						this list.
					</p>
				{/if}
			</CardContent>
		</Card>

		<div class="flex flex-wrap justify-end gap-2">
			<Button variant="outline" onclick={() => goTo(1)}>Back</Button>
			{#if sharedLeft > 0}
				<Button variant="outline" disabled={isLoading} onclick={load}>Check again</Button>
			{/if}
			<Button disabled={!preview || sharedLeft > 0} onclick={() => goTo(3)}>Continue</Button>
		</div>
	{:else}
		<h2 bind:this={heading} tabindex="-1" class="text-lg font-semibold outline-none">
			Delete your account
		</h2>
		<div class="space-y-2 text-sm">
			<p>
				Your account and everything listed in step 1 are deleted in {preview?.graceDays} days. Every
				device you're signed in on is signed out now.
			</p>
			<p>To cancel, sign in again before then.</p>
			<p class="text-muted-foreground">
				Changes this device hasn't synced yet stay on it, and sync if you sign in again in time.
			</p>
		</div>

		<form
			class="space-y-4"
			onsubmit={event => {
				event.preventDefault();
				void scheduleDeletion();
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
				<Button variant="outline" disabled={scheduling} onclick={() => goTo(2)}>Back</Button>
				<Button type="submit" variant="destructive" disabled={!confirmed || scheduling}>
					{#if scheduling}
						<LoaderCircle class="size-4 animate-spin" aria-hidden="true" />
						Deleting…
					{:else}
						Delete my account
					{/if}
				</Button>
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
/>
