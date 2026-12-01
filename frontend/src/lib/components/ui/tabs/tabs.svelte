<script lang="ts" module>
	import { getContext, setContext } from 'svelte';
	import type { HTMLAttributes } from 'svelte/elements';

	export type TabsOrientation = 'horizontal' | 'vertical';

	export type TabsContext = {
		readonly value: string;
		readonly orientation: TabsOrientation;
		readonly loop: boolean;
		readonly activationMode: 'automatic' | 'manual';
		readonly disabled: boolean;
		readonly triggerIds: Record<string, string>;
		readonly contentIds: Record<string, string>;
		select(_value: string): void;
	};

	export type TabsRootProps = HTMLAttributes<HTMLDivElement> & {
		ref?: HTMLElement | null;
		value?: string;
		onValueChange?: (_value: string) => void;
		orientation?: TabsOrientation;
		loop?: boolean;
		activationMode?: 'automatic' | 'manual';
		disabled?: boolean;
	};

	const TABS = Symbol('tabs');

	export function getTabsContext(): TabsContext {
		return getContext<TabsContext>(TABS);
	}
</script>

<script lang="ts">
	import { cn } from '#lib/utils.js';

	let {
		ref = $bindable(null),
		value = $bindable(''),
		onValueChange,
		orientation = 'horizontal',
		loop = true,
		activationMode = 'automatic',
		disabled = false,
		class: className,
		children,
		...restProps
	}: TabsRootProps = $props();

	const triggerIds = $state<Record<string, string>>({});
	const contentIds = $state<Record<string, string>>({});

	setContext<TabsContext>(TABS, {
		get value() {
			return value;
		},
		get orientation() {
			return orientation;
		},
		get loop() {
			return loop;
		},
		get activationMode() {
			return activationMode;
		},
		get disabled() {
			return disabled;
		},
		triggerIds,
		contentIds,
		select(next) {
			if (next === value) return;
			value = next;
			onValueChange?.(next);
		}
	});
</script>

<div
	bind:this={ref}
	{...restProps}
	data-slot="tabs"
	data-orientation={orientation}
	class={cn('flex flex-col gap-2', className)}
>
	{@render children?.()}
</div>
