<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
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
			<AlertDialog.Title>{m.expf_scan_title()}</AlertDialog.Title>
			<AlertDialog.Description>
				{m.expf_scan_disclosure()}
			</AlertDialog.Description>
		</AlertDialog.Header>
		<AlertDialog.Footer>
			<AlertDialog.Cancel onclick={() => (open = false)}>{m.common_cancel()}</AlertDialog.Cancel>
			<AlertDialog.Action onclick={onContinue}>{m.expf_continue()}</AlertDialog.Action>
		</AlertDialog.Footer>
	</AlertDialog.Content>
</AlertDialog.Root>
