<script lang="ts">
	import { Repeat } from '@lucide/svelte';
	import { m } from '#lib/paraglide/messages.js';
</script>

<span
	class="inline-flex items-center gap-1 rounded-full border border-border bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground"
	title={m.exp_recurring_hint()}
>
	<Repeat class="size-3" />
	{m.exp_recurring()}
</span>
