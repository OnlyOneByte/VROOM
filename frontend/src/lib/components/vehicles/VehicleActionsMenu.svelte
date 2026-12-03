<script lang="ts">
	import type { Snippet } from 'svelte';
	import * as Popover from '#lib/components/ui/popover/index.ts';

	interface Props {
		open: boolean;
		trigger: HTMLElement | null;
		id: string;
		children: Snippet;
	}

	let { open = $bindable(false), trigger, id, children }: Props = $props();

	Popover.popoverPopup.load();

	function focusTrigger(event: Event) {
		if (!trigger?.isConnected) return;
		event.preventDefault();
		trigger.focus({ preventScroll: true });
	}
</script>

<Popover.Root bind:open>
	<Popover.Content
		{id}
		align="end"
		class="flex w-48 flex-col p-1"
		aria-label="Vehicle actions"
		customAnchor={trigger}
		onCloseAutoFocus={focusTrigger}
	>
		{@render children()}
	</Popover.Content>
</Popover.Root>
