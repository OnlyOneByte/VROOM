<script lang="ts">
	import { GitBranch } from '@lucide/svelte';
	import { m } from '#lib/paraglide/messages.js';
	import { cn } from '#lib/utils.js';

	let { class: className = '' }: { class?: string } = $props();
</script>

<span
	class={cn(
		'inline-flex items-center gap-1 rounded-full border border-border bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground',
		className
	)}
>
	<GitBranch class="size-3" />
	{m.exp_split()}
</span>
