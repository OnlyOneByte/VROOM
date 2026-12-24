<script module lang="ts">
	export const loadActionsMenu = () => import('#lib/components/vehicles/VehicleActionsMenu.svelte');
</script>

<script lang="ts">
	import { resolve } from '$app/paths';
	import { routes, paramRoutes } from '#lib/routes.ts';
	import { Plus, Users, Ellipsis, Pencil, Bell, Archive } from '@lucide/svelte';
	import { Button } from '#lib/components/ui/button/index.ts';
	import VehicleHeader from '#lib/components/vehicles/VehicleHeader.svelte';
	import { handleErrorWithNotification } from '#lib/utils/error-handling.ts';
	import type { ComponentProps } from 'svelte';

	let {
		vehicle,
		vehicleId,
		displayName,
		coverPhotoUrl,
		odometer,
		odometerLoading,
		distanceUnit,
		canEditVehicle,
		offersShare,
		canAddReminder,
		offersArchive,
		savedOnly,
		showAddExpenseAction,
		addExpenseHref,
		onShare,
		onArchive
	}: ComponentProps<typeof VehicleHeader> & {
		vehicleId: string;
		canEditVehicle: boolean;
		offersShare: boolean;
		canAddReminder: boolean;
		offersArchive: boolean;
		savedOnly: boolean;
		showAddExpenseAction: boolean;
		addExpenseHref: string;
		onShare: () => void;
		onArchive: () => void;
	} = $props();

	let moreMenuOpen = $state(false);
	let hasOpenedMoreMenu = $state(false);
	let moreMenuTrigger = $state<HTMLElement | null>(null);
	let actionsMenuLoading: Promise<void> | null = null;
	const MORE_MENU_ID = 'vehicle-actions-menu';

	function toggleMoreMenu() {
		moreMenuOpen = !moreMenuOpen;
		if (!moreMenuOpen || hasOpenedMoreMenu || actionsMenuLoading) return;
		actionsMenuLoading = loadActionsMenu()
			.then(() => {
				hasOpenedMoreMenu = true;
			})
			.catch(error => {
				moreMenuOpen = false;
				handleErrorWithNotification(error, "Couldn't open the actions menu");
			})
			.finally(() => {
				actionsMenuLoading = null;
			});
	}

	let newReminderHref = $derived(
		`${resolve(routes.reminderNew)}?${new URLSearchParams({ vehicleId })}`
	);
</script>

<div class="flex items-start justify-between gap-4 sm:flex-wrap">
	<div class="min-w-0 grow basis-[min-content]">
		<VehicleHeader
			{vehicle}
			{displayName}
			{coverPhotoUrl}
			{odometer}
			{odometerLoading}
			{distanceUnit}
		/>
	</div>
	<div class="flex shrink-0 items-center gap-2">
		{#if (canEditVehicle || offersShare || canAddReminder || offersArchive) && !savedOnly}
			{#if canEditVehicle}
				<Button
					variant="outline"
					size="sm"
					href={resolve(paramRoutes.vehicleEdit, { id: vehicleId })}
					class="hidden h-10 shrink-0 lg:inline-flex"
				>
					<Pencil class="mr-2 h-4 w-4" aria-hidden="true" />
					Edit
				</Button>
			{/if}
			{#if canAddReminder}
				<Button
					variant="outline"
					size="sm"
					href={newReminderHref}
					aria-label="New reminder"
					title="New reminder"
					class="hidden h-10 shrink-0 lg:inline-flex lg:max-xl:w-10 lg:max-xl:px-0"
				>
					<Bell class="h-4 w-4 xl:mr-2" aria-hidden="true" />
					<span class="hidden xl:inline">New reminder</span>
				</Button>
			{/if}
			{#if offersShare}
				<Button
					variant="outline"
					size="sm"
					onclick={onShare}
					class="hidden h-10 shrink-0 lg:inline-flex"
				>
					<Users class="h-4 w-4 mr-2" aria-hidden="true" />
					Share
				</Button>
			{/if}
			{#if offersArchive}
				<Button
					variant="outline"
					size="sm"
					onclick={onArchive}
					aria-label="Archive"
					title="Sold it? Archive it"
					class="hidden h-10 shrink-0 lg:inline-flex lg:max-xl:w-10 lg:max-xl:px-0"
				>
					<Archive class="h-4 w-4 xl:mr-2" aria-hidden="true" />
					<span class="hidden xl:inline">Archive</span>
				</Button>
			{/if}
			<div class="lg:hidden">
				<Button
					bind:ref={moreMenuTrigger}
					variant="outline"
					size="icon-lg"
					aria-label="More actions"
					aria-haspopup="dialog"
					aria-expanded={moreMenuOpen}
					aria-controls={moreMenuOpen && hasOpenedMoreMenu ? MORE_MENU_ID : undefined}
					onpointerenter={() => void loadActionsMenu().catch(() => {})}
					onclick={toggleMoreMenu}
				>
					<Ellipsis class="h-4 w-4" />
				</Button>
				{#if hasOpenedMoreMenu}
					{#await loadActionsMenu() then { default: VehicleActionsMenu }}
						<VehicleActionsMenu
							bind:open={moreMenuOpen}
							trigger={moreMenuTrigger}
							id={MORE_MENU_ID}
						>
							{#if canEditVehicle}
								<Button
									variant="ghost"
									class="h-10 w-full justify-start"
									href={resolve(paramRoutes.vehicleEdit, { id: vehicleId })}
								>
									<Pencil class="mr-2 h-4 w-4" aria-hidden="true" />
									Edit
								</Button>
							{/if}
							{#if canAddReminder}
								<Button variant="ghost" class="h-10 w-full justify-start" href={newReminderHref}>
									<Bell class="mr-2 h-4 w-4" aria-hidden="true" />
									New reminder
								</Button>
							{/if}
							{#if offersShare}
								<Button
									variant="ghost"
									class="h-10 w-full justify-start"
									onclick={() => {
										moreMenuOpen = false;
										onShare();
									}}
								>
									<Users class="mr-2 h-4 w-4" aria-hidden="true" />
									Share
								</Button>
							{/if}
							{#if offersArchive}
								<Button
									variant="ghost"
									class="h-10 w-full justify-start"
									onclick={() => {
										moreMenuOpen = false;
										onArchive();
									}}
								>
									<Archive class="mr-2 h-4 w-4" aria-hidden="true" />
									Archive
								</Button>
							{/if}
						</VehicleActionsMenu>
					{:catch}{/await}
				{/if}
			</div>
		{/if}
		{#if showAddExpenseAction}
			<Button
				size="lg"
				class="max-sm:w-10 max-sm:has-[>svg]:px-0 lg:hidden"
				href={addExpenseHref}
				aria-label="Add expense"
			>
				<Plus class="h-4 w-4 sm:mr-2" aria-hidden="true" />
				<span class="hidden sm:inline">Add expense</span>
			</Button>
		{/if}
	</div>
</div>
