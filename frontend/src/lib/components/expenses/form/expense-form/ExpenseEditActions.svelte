<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import { Copy, Trash2 } from '@lucide/svelte';
	import { Button } from '#lib/components/ui/button/index.ts';

	interface Props {
		canDuplicate: boolean;
		mayDelete: boolean;
		busy: boolean;
		demo: boolean;
		onDuplicate: () => void;
		onDelete: () => void;
	}

	let { canDuplicate, mayDelete, busy, demo, onDuplicate, onDelete }: Props = $props();

	function keepFieldFocus(event: MouseEvent) {
		event.preventDefault();
	}
</script>

<div class="flex flex-wrap gap-2">
	{#if canDuplicate}
		<Button
			type="button"
			variant="outline"
			onmousedown={keepFieldFocus}
			onclick={onDuplicate}
			disabled={busy}
		>
			<Copy aria-hidden="true" />
			{m.expf_duplicate()}
		</Button>
	{/if}
	{#if mayDelete}
		<Button
			type="button"
			variant="outline"
			class="text-destructive hover:text-destructive"
			onmousedown={keepFieldFocus}
			onclick={onDelete}
			disabled={demo || busy}
		>
			<Trash2 aria-hidden="true" />
			{m.common_delete()}
		</Button>
	{/if}
</div>
