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
			<AlertDialog.Title>Chat with the AI assistant</AlertDialog.Title>
			<AlertDialog.Description>
				Your question and the car data needed to answer it (vehicles, expenses, and summaries) are
				sent to the AI provider you configured. Questions about a car shared with you are off until
				its owner allows them for you (co-owners can ask by default). Its data then still goes to
				your provider, never the owner's. The assistant is read-only and can never change your data,
				and VROOM stores nothing from the conversation. For maximum privacy, configure a self-hosted
				(Ollama) provider so nothing leaves your machine.
			</AlertDialog.Description>
		</AlertDialog.Header>
		<AlertDialog.Footer>
			<AlertDialog.Cancel onclick={() => (open = false)}>Cancel</AlertDialog.Cancel>
			<AlertDialog.Action onclick={onContinue}>Continue</AlertDialog.Action>
		</AlertDialog.Footer>
	</AlertDialog.Content>
</AlertDialog.Root>
