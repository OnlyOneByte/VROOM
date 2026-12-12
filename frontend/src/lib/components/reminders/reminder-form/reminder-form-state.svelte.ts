import { SvelteDate } from 'svelte/reactivity';
import { resetSplitAllocations, type SplitAllocationDraft } from '#lib/utils/expense-helpers.ts';
import type { ReminderWithVehicles, Vehicle } from '#lib/types/index.ts';
import {
	draftFromReminder,
	emptyReminderDraft,
	hasMileageTrigger,
	hasTimeTrigger,
	shouldShowSplitEditor,
	type ReminderDraft,
	type SplitMethod
} from '#lib/utils/reminder-form-model.ts';
import { buildReminderPayload, type ReminderPayload } from '#lib/utils/reminder-form-payload.ts';
import { validateReminderDraft } from './reminder-form-validation';

export class ReminderFormState {
	values = $state<ReminderDraft>(emptyReminderDraft([], new SvelteDate()));
	errors = $state<Record<string, string>>({});
	isSubmitting = $state(false);
	isNew = $state(true);
	vehicles = $state<Vehicle[]>([]);
	currency = $derived(
		this.vehicles.find(v => v.id === this.values.selectedVehicleIds[0])?.ownerCurrency
	);

	hasTimeAxis = $derived(hasTimeTrigger(this.values.triggerMode));
	hasMileageAxis = $derived(hasMileageTrigger(this.values.triggerMode));
	showSplitEditor = $derived(shouldShowSplitEditor(this.values));

	load(
		reminder: ReminderWithVehicles | null,
		vehicles: Vehicle[],
		preset: Partial<ReminderDraft> = {}
	) {
		this.errors = {};
		this.isNew = reminder === null;
		this.vehicles = vehicles;
		this.values = reminder
			? draftFromReminder(reminder)
			: { ...emptyReminderDraft(vehicles, new SvelteDate()), ...preset };
	}

	toggleVehicle(vehicleId: string) {
		const ids = this.values.selectedVehicleIds.includes(vehicleId)
			? this.values.selectedVehicleIds.filter(id => id !== vehicleId)
			: [...this.values.selectedVehicleIds, vehicleId];
		this.values.selectedVehicleIds = ids;
		this.values.splitAllocations = resetSplitAllocations(this.values.splitMethod, ids);
	}

	setSplitMethod(method: SplitMethod) {
		this.values.splitMethod = method;
		this.values.splitAllocations = resetSplitAllocations(method, this.values.selectedVehicleIds);
	}

	setSplitAllocations(allocations: SplitAllocationDraft[]) {
		this.values.splitAllocations = allocations;
	}

	validate(): boolean {
		this.errors = validateReminderDraft(this.values, this.currency);
		return Object.keys(this.errors).length === 0;
	}

	toPayload(): ReminderPayload {
		return buildReminderPayload(this.values);
	}
}
