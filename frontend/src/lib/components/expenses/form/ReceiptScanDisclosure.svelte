<script lang="ts">
	import * as AlertDialog from '#lib/components/ui/alert-dialog/index.ts';

	interface Props {
		open: boolean;
		onContinue: () => void;
	}
	let { open = $bindable(), onContinue }: Props = $props();
</script>

<AlertDialog.Root bind:open>
	<AlertDialog.Content>
		<AlertDialog.Header>
			<AlertDialog.Title>Scan a receipt</AlertDialog.Title>
			<AlertDialog.Description>
				Your receipt photo is read by the provider chosen in Settings → AI helpers: the built-in
				text reader on your VROOM server, or an AI provider you added, which then receives the
				image. It fills in the amount, date and fuel details, and you review them before anything is
				saved. Nothing is stored by VROOM until you save the expense.
			</AlertDialog.Description>
		</AlertDialog.Header>
		<AlertDialog.Footer>
			<AlertDialog.Cancel onclick={() => (open = false)}>Cancel</AlertDialog.Cancel>
			<AlertDialog.Action onclick={onContinue}>Continue</AlertDialog.Action>
		</AlertDialog.Footer>
	</AlertDialog.Content>
</AlertDialog.Root>
