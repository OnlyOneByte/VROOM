<script lang="ts">
	import { User } from '@lucide/svelte';
	import { initialsOf } from '#lib/utils/initials.ts';

	let { name }: { name: string | null | undefined } = $props();
	let initials = $derived(initialsOf(name));
</script>

<span
	aria-hidden="true"
	data-slot="initials-avatar"
	class="grid size-9 shrink-0 place-items-center rounded-full bg-surface text-sm font-semibold text-foreground ring-1 ring-border ring-inset"
>
	{#if initials}{initials}{:else}<User class="h-4 w-4" />{/if}
</span>
