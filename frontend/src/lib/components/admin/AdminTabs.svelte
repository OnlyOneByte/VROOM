<script lang="ts">
	import { page } from '$app/state';
	import { resolve } from '$app/paths';
	import { cn } from '#lib/utils.ts';
	import type { AdminTab } from '#lib/utils/admin-access.ts';

	let { tabs }: { tabs: AdminTab[] } = $props();
</script>

<nav aria-label="Admin" class="-mx-4 overflow-x-auto px-4 sm:mx-0 sm:px-0">
	<ul class="flex min-w-max gap-6 border-b border-border">
		{#each tabs as tab (tab.href)}
			{@const current = page.url.pathname.startsWith(tab.href)}
			<li>
				<a
					href={resolve(tab.href)}
					aria-current={current ? 'page' : undefined}
					class={cn(
						'-mb-px inline-flex min-h-11 items-center border-b-2 text-sm font-medium transition-colors duration-200',
						'rounded-t-md outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50',
						current
							? 'border-foreground text-foreground'
							: 'border-transparent text-muted-foreground hover:text-foreground'
					)}
				>
					{tab.name}
				</a>
			</li>
		{/each}
	</ul>
</nav>
