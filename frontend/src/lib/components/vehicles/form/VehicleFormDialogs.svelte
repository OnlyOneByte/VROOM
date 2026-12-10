<script lang="ts">
	import { Car, LoaderCircle, Trash2 } from '@lucide/svelte';
	import ConfirmDialog from '#lib/components/common/ConfirmDialog.svelte';
	import { Card, CardContent } from '#lib/components/ui/card/index.ts';
	import {
		AlertDialog,
		AlertDialogAction,
		AlertDialogCancel,
		AlertDialogContent,
		AlertDialogDescription,
		AlertDialogFooter,
		AlertDialogHeader,
		AlertDialogTitle
	} from '#lib/components/ui/alert-dialog/index.ts';
	import { getVehicleDisplayName, getVehicleMetaName } from '#lib/utils/vehicle-helpers.ts';
	import type { Vehicle } from '#lib/types/index.ts';

	interface Props {
		vehicle: Vehicle | null;
		isDeleting: boolean;
		showDeleteConfirm: boolean;
		showPayoffConfirm: boolean;
		showUnitChangeConfirm: boolean;
		payoffConfirmCopy: { title: string; description: string; confirmLabel: string };
		unitChangeDescription: string;
		onDelete: () => unknown;
		onPayOff: () => void | Promise<void>;
		onChangeUnits: () => void | Promise<void>;
	}

	let {
		vehicle,
		isDeleting,
		showDeleteConfirm = $bindable(),
		showPayoffConfirm = $bindable(),
		showUnitChangeConfirm = $bindable(),
		payoffConfirmCopy,
		unitChangeDescription,
		onDelete,
		onPayOff,
		onChangeUnits
	}: Props = $props();
</script>

<AlertDialog bind:open={showDeleteConfirm}>
	<AlertDialogContent>
		<AlertDialogHeader>
			<AlertDialogTitle>Delete vehicle</AlertDialogTitle>
			<AlertDialogDescription>
				Are you sure you want to delete this vehicle? This permanently deletes the vehicle and
				everything attached to it — all expenses, fuel and charging history, odometer readings,
				financing details, and uploaded photos. This action cannot be undone.
			</AlertDialogDescription>
		</AlertDialogHeader>

		{#if vehicle}
			{@const metaName = getVehicleMetaName(vehicle)}
			<Card class="bg-muted/50">
				<CardContent class="p-4">
					<div class="flex items-center gap-3">
						<div class="p-2 rounded-lg bg-destructive/10 text-destructive">
							<Car class="h-4 w-4" />
						</div>
						<div>
							<p class="font-medium">
								{getVehicleDisplayName(vehicle)}
							</p>
							{#if metaName}
								<p class="text-sm text-muted-foreground">{metaName}</p>
							{/if}
						</div>
					</div>
				</CardContent>
			</Card>
		{/if}

		<AlertDialogFooter>
			<AlertDialogCancel disabled={isDeleting}>Cancel</AlertDialogCancel>
			<AlertDialogAction
				onclick={onDelete}
				disabled={isDeleting}
				class="bg-destructive text-destructive-foreground hover:bg-destructive/90"
			>
				{#if isDeleting}
					<LoaderCircle class="h-4 w-4 animate-spin mr-2" />
					Deleting...
				{:else}
					<Trash2 class="h-4 w-4 mr-2" />
					Delete vehicle
				{/if}
			</AlertDialogAction>
		</AlertDialogFooter>
	</AlertDialogContent>
</AlertDialog>

<ConfirmDialog
	bind:open={showPayoffConfirm}
	title={payoffConfirmCopy.title}
	description={payoffConfirmCopy.description}
	confirmLabel={payoffConfirmCopy.confirmLabel}
	destructive={false}
	onConfirm={onPayOff}
/>

<ConfirmDialog
	bind:open={showUnitChangeConfirm}
	title="Change units for this vehicle?"
	description={unitChangeDescription}
	confirmLabel="Change units"
	destructive={false}
	onConfirm={onChangeUnits}
/>
