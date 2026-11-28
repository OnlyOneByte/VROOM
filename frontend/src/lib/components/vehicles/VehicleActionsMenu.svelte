<script lang="ts">
	import type { Snippet } from 'svelte';
	import * as Popover from '#lib/components/ui/popover/index.ts';

	interface Props {
		open: boolean;
		trigger: HTMLElement | null;
		children: Snippet;
	}

	let { open = $bindable(false), trigger, children }: Props = $props();

	function keepTriggerToggle(event: PointerEvent) {
		if (event.target instanceof Node && trigger?.contains(event.target)) event.preventDefault();
	}

	function focusTrigger(event: Event) {
		if (!trigger?.isConnected) return;
		event.preventDefault();
		trigger.focus({ preventScroll: true });
	}
</script>

<Popover.Root bind:open>
	<Popover.Content
		align="end"
		class="flex w-48 flex-col p-1"
		aria-label="Vehicle actions"
		customAnchor={trigger}
		onInteractOutside={keepTriggerToggle}
		onCloseAutoFocus={focusTrigger}
	>
		{@render children()}
	</Popover.Content>
</Popover.Root>
