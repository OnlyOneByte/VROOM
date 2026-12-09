<script lang="ts">
	import ConfirmDialog from '#lib/components/common/ConfirmDialog.svelte';
	import { Checkbox } from '#lib/components/ui/checkbox/index.ts';

	interface Props {
		open: boolean;
		keepOdometer: boolean;
		onConfirm: () => Promise<void>;
	}

	let { open = $bindable(), keepOdometer = $bindable(), onConfirm }: Props = $props();
</script>

<ConfirmDialog
	bind:open
	title="Delete this trip?"
	description="This removes the trip from your mileage log. This cannot be undone."
	confirmLabel="Delete trip"
	{onConfirm}
>
	<label class="flex items-start gap-3 rounded-md border border-border-strong p-3 text-sm">
		<Checkbox bind:checked={keepOdometer} aria-label="Keep the linked odometer reading" />
		<span>
			<span class="font-medium">Keep the linked odometer reading</span>
			<span class="block text-muted-foreground">
				This trip added a reading to the vehicle's odometer history. Leave this checked to keep it,
				or uncheck to remove that reading too.
			</span>
		</span>
	</label>
</ConfirmDialog>
