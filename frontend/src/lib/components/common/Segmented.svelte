<script lang="ts" generics="T extends string">
	import { RadioGroup } from 'bits-ui';
	import { cn } from '#lib/utils.ts';

	interface Props {
		value: T;
		options: readonly { value: T; label: string }[];
		label: string;
		onValueChange?: (_value: T) => void;
		readonly?: boolean;
		class?: string;
		describedby?: string;
	}

	let {
		value,
		options,
		label,
		onValueChange,
		readonly = false,
		class: className,
		describedby
	}: Props = $props();
</script>

<RadioGroup.Root
	bind:value={
		() => value,
		v => {
			if (v && v !== value && !readonly) onValueChange?.(v as T);
		}
	}
	{readonly}
	orientation="horizontal"
	aria-label={label}
	aria-describedby={describedby}
	class={cn(
		'inline-flex shrink-0 gap-0.5 rounded-full bg-sunk p-0.5 data-[readonly]:cursor-wait',
		className
	)}
	data-slot="segmented"
>
	{#each options as option (option.value)}
		<RadioGroup.Item
			value={option.value}
			class="h-10 rounded-full px-3.5 text-sm font-semibold text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 dark:focus-visible:ring-ring data-[state=checked]:bg-surface data-[state=checked]:text-foreground data-[state=checked]:shadow-[0_0_0_1px_var(--border-strong)] dark:data-[state=checked]:bg-primary dark:data-[state=checked]:text-primary-foreground dark:data-[state=checked]:hover:text-primary-foreground forced-colors:data-[state=checked]:outline-2 forced-colors:data-[state=checked]:outline-solid forced-colors:data-[state=checked]:outline-[Highlight]"
		>
			{option.label}
		</RadioGroup.Item>
	{/each}
</RadioGroup.Root>
