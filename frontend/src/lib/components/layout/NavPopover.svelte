<script lang="ts">
	import type { Snippet } from 'svelte';
	import { Dialog as DialogPrimitive } from 'bits-ui';

	interface Props {
		open: boolean;
		title: string;
		trigger: HTMLElement | undefined;
		class: string;
		children: Snippet;
	}

	let { open = $bindable(false), title, trigger, class: className, children }: Props = $props();

	function keepTriggerToggle(event: PointerEvent) {
		if (event.target instanceof Node && trigger?.contains(event.target)) event.preventDefault();
	}

	function focusTrigger(event: Event) {
		if (!trigger?.isConnected) return;
		event.preventDefault();
		trigger.focus({ preventScroll: true });
	}
</script>

<DialogPrimitive.Root bind:open>
	<DialogPrimitive.Content
		class={className}
		trapFocus
		preventScroll={false}
		onInteractOutside={keepTriggerToggle}
		onCloseAutoFocus={focusTrigger}
	>
		<DialogPrimitive.Title class="sr-only">{title}</DialogPrimitive.Title>
		{@render children()}
	</DialogPrimitive.Content>
</DialogPrimitive.Root>
