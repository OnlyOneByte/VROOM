<script lang="ts">
	import { CircleAlert, CircleCheck, CircleDashed, CircleMinus } from '@lucide/svelte';
	import AdminShell from '#lib/components/admin/AdminShell.svelte';
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import { Skeleton } from '#lib/components/ui/skeleton/index.ts';
	import { adminApi, type ServerHealth } from '#lib/services/admin-api.ts';
	import { userFacingErrorMessage } from '#lib/utils/error-handling.ts';
	import {
		JOB_LABELS,
		jobState,
		jobSummary,
		providerGroups,
		providerSummary,
		uptimeLabel,
		type JobState
	} from '#lib/utils/server-health.ts';

	let health = $state<ServerHealth | null>(null);
	let loadError = $state<string | null>(null);

	async function load() {
		loadError = null;
		try {
			health = await adminApi.health();
		} catch (e) {
			loadError = userFacingErrorMessage(e);
		}
	}

	const STATE_ICON: Record<JobState, typeof CircleCheck> = {
		ok: CircleCheck,
		failed: CircleAlert,
		waiting: CircleDashed,
		off: CircleMinus
	};
	const STATE_CLASS: Record<JobState, string> = {
		ok: 'text-success',
		failed: 'text-destructive',
		waiting: 'text-muted-foreground',
		off: 'text-muted-foreground'
	};

	let groups = $derived(health ? providerGroups(health.providers) : []);
</script>

<svelte:head>
	<title>Health - VROOM Car Tracker</title>
	<meta name="description" content="How this VROOM server is doing" />
</svelte:head>

{#snippet section(title: string, id: string)}
	<h2 {id} class="text-sm font-semibold">{title}</h2>
{/snippet}

<AdminShell
	title="Health"
	description="How this server is doing right now. Nothing here shows anyone's data."
	permission="server.health.read"
	onAllowed={load}
>
	{#if loadError}
		<LoadErrorCard title="Couldn't load server health" message={loadError} onRetry={load} />
	{:else if !health}
		<div class="grid gap-6 lg:grid-cols-2" data-testid="health-loading">
			<Skeleton class="h-48 w-full rounded-xl" />
			<Skeleton class="h-48 w-full rounded-xl" />
		</div>
	{:else}
		<div class="grid gap-x-10 gap-y-8 lg:grid-cols-2">
			<section aria-labelledby="health-server" class="space-y-2">
				{@render section('Server', 'health-server')}
				<dl class="divide-y divide-border text-sm">
					<div class="flex justify-between gap-4 py-3">
						<dt class="text-muted-foreground">Version</dt>
						<dd class="font-medium tabular-nums">{health.version}</dd>
					</div>
					<div class="flex justify-between gap-4 py-3">
						<dt class="text-muted-foreground">Database</dt>
						<dd class="font-medium">{health.database === 'postgres' ? 'PostgreSQL' : 'SQLite'}</dd>
					</div>
					<div class="flex justify-between gap-4 py-3">
						<dt class="text-muted-foreground">Running for</dt>
						<dd class="font-medium tabular-nums">{uptimeLabel(health.uptimeSeconds)}</dd>
					</div>
					<div class="flex justify-between gap-4 py-3">
						<dt class="text-muted-foreground">Sign-in apps</dt>
						<dd class="text-right font-medium">
							{#if health.signIn.length > 0}
								{health.signIn.map(app => app.displayName).join(', ')}
							{:else}
								<span class="text-warning">None set up</span>
							{/if}
						</dd>
					</div>
				</dl>
			</section>

			<section aria-labelledby="health-jobs" class="space-y-2">
				{@render section('Background jobs', 'health-jobs')}
				<ul class="divide-y divide-border" data-testid="health-jobs">
					{#each health.jobs as job (job.name)}
						{@const state = jobState(job)}
						{@const Icon = STATE_ICON[state]}
						<li class="flex gap-3 py-3">
							<Icon class="mt-0.5 h-5 w-5 shrink-0 {STATE_CLASS[state]}" aria-hidden="true" />
							<div class="min-w-0 space-y-0.5">
								<p class="text-sm font-medium">{JOB_LABELS[job.name]?.name ?? job.name}</p>
								<p class="text-xs text-muted-foreground">{JOB_LABELS[job.name]?.what ?? ''}</p>
								<p class="text-sm {state === 'failed' ? 'text-destructive' : ''}">
									{jobSummary(job)}
								</p>
							</div>
						</li>
					{/each}
				</ul>
				<p class="text-xs text-muted-foreground">Job times reset when the server restarts.</p>
			</section>

			<section aria-labelledby="health-providers" class="space-y-2 lg:col-span-2">
				{@render section('Connected providers', 'health-providers')}
				{#if groups.length === 0}
					<p class="py-3 text-sm text-muted-foreground" data-testid="health-no-providers">
						Nobody has connected storage, AI or another provider yet.
					</p>
				{:else}
					<ul class="divide-y divide-border text-sm" data-testid="health-providers">
						{#each groups as group (group.label)}
							<li class="flex flex-wrap justify-between gap-x-4 gap-y-1 py-3">
								<span class="font-medium">{group.label}</span>
								<span class="tabular-nums">
									{providerSummary(group)}{#if group.attention > 0}<span class="text-warning">
											· {group.attention}
											{group.attention === 1 ? 'needs' : 'need'} attention
										</span>{/if}
								</span>
							</li>
						{/each}
					</ul>
				{/if}
				<p class="text-xs text-muted-foreground">Counts only: no names, accounts or settings.</p>
			</section>
		</div>
	{/if}
</AdminShell>
