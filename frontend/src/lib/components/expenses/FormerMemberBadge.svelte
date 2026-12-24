<script lang="ts">
	import { UserX } from '@lucide/svelte';
	import { m } from '#lib/paraglide/messages.js';
</script>

<span
	class="inline-flex items-center gap-1 rounded-full border border-border bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground"
	title={m.exp_former_member_hint()}
>
	<UserX class="size-3" aria-hidden="true" />
	{m.exp_former_member()}
</span>
