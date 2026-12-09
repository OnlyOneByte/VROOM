<script lang="ts">
	import { LoaderCircle } from '@lucide/svelte';
	import { Button } from '#lib/components/ui/button/index.ts';
	import * as Dialog from '#lib/components/ui/dialog/index.ts';
	import { formatDate, formatNumber } from '#lib/utils/formatters.ts';

	interface Props {
		open: boolean;
		saved: { odometer: number; recordedAt: string } | null;
		error: string | null;
		deleting: boolean;
		onDelete: () => void;
	}

	let { open = $bindable(), saved, error, deleting, onDelete }: Props = $props();
</script>

<Dialog.Root bind:open>
	<Dialog.Content class="sm:max-w-sm">
		<Dialog.Header>
			<Dialog.Title>Delete reading</Dialog.Title>
			<Dialog.Description>
				{#if saved}
					Delete the {formatNumber(saved.odometer, 0)} reading from {formatDate(saved.recordedAt)}?
				{:else}
					Delete this odometer reading?
				{/if}
				This can't be undone.
			</Dialog.Description>
		</Dialog.Header>
		{#if error}
			<p class="text-sm text-destructive">{error}</p>
		{/if}
		<Dialog.Footer>
			<Button variant="outline" onclick={() => (open = false)}>Cancel</Button>
			<Button variant="destructive" disabled={deleting} onclick={onDelete}>
				{#if deleting}
					<LoaderCircle class="mr-2 h-4 w-4 animate-spin" />
				{/if}
				Delete
			</Button>
		</Dialog.Footer>
	</Dialog.Content>
</Dialog.Root>
