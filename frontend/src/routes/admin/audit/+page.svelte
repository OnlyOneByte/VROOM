<script lang="ts">
	import { untrack } from 'svelte';
	import { MediaQuery } from 'svelte/reactivity';
	import { page } from '$app/state';
	import { ListFilter, LoaderCircle } from '@lucide/svelte';
	import { replaceQuery } from '#lib/utils/url-state.ts';
	import { snapshot } from '$app/navigation';
	import { loadBackTo } from '#lib/utils/scroll-restore.ts';
	import AdminShell from '#lib/components/admin/AdminShell.svelte';
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import DatePicker from '#lib/components/common/date-picker.svelte';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { Label } from '#lib/components/ui/label/index.ts';
	import * as Select from '#lib/components/ui/select/index.ts';
	import { Skeleton } from '#lib/components/ui/skeleton/index.ts';
	import {
		adminApi,
		type AuditEvent,
		type AuditQuery,
		type ServerAccount
	} from '#lib/services/admin-api.ts';
	import { can, type PackedRules } from '#lib/utils/permissions.ts';
	import { formatDateWith } from '#lib/utils/formatters.ts';
	import { accountName } from '#lib/utils/admin-accounts.ts';
	import {
		AUDIT_ACTION_LABELS,
		auditActor,
		auditSentence,
		endOfDaySeconds
	} from '#lib/utils/audit-entries.ts';
	import {
		handleErrorWithNotification,
		userFacingErrorMessage
	} from '#lib/utils/error-handling.ts';

	const ANY = 'any';

	let events = $state<AuditEvent[] | null>(null);
	let next = $state<string | null>(null);
	let loadError = $state<string | null>(null);
	let loadingMore = $state(false);
	let people = $state<ServerAccount[]>([]);
	const opened = page.url.searchParams;
	const openedAction = opened.get('action') ?? '';
	const openedUntil = opened.get('until') ?? '';
	let action = $state(Object.hasOwn(AUDIT_ACTION_LABELS, openedAction) ? openedAction : ANY);
	let actor = $state(opened.get('actor')?.trim() || ANY);
	let until = $state<string | undefined>(
		/^\d{4}-\d{2}-\d{2}$/.test(openedUntil) ? openedUntil : undefined
	);
	let started = $state(false);

	const filterParams = () => ({
		action: action === ANY ? null : action,
		actor: actor === ANY ? null : actor,
		until: until ?? null
	});
	let paramsWritten = JSON.stringify(untrack(filterParams));
	$effect(() => {
		const params = filterParams();
		const key = JSON.stringify(params);
		if (key === paramsWritten) return;
		paramsWritten = key;
		void replaceQuery(params);
	});

	let query = $derived<AuditQuery>({
		action: action === ANY ? undefined : action,
		actor: actor === ANY ? undefined : actor,
		until: until ? endOfDaySeconds(until) : undefined
	});
	let filtered = $derived(action !== ANY || actor !== ANY || until !== undefined);
	let showFilters = $derived(filtered || events === null || events.length > 0);

	let generation = 0;
	let loadedBefore = 0;
	snapshot({ capture: () => events?.length ?? 0, restore: count => (loadedBefore = count) });
	const shownEvents = {
		get loaded() {
			return events?.length ?? 0;
		},
		total: Number.POSITIVE_INFINITY
	};

	async function load() {
		const mine = ++generation;
		loadError = null;
		events = null;
		next = null;
		loadingMore = false;
		try {
			const firstPage = await adminApi.listAudit(query);
			if (mine !== generation) return;
			events = firstPage.events;
			next = firstPage.next;
		} catch (e) {
			if (mine === generation) loadError = userFacingErrorMessage(e);
			return;
		}
		const count = loadedBefore;
		loadedBefore = 0;
		await loadBackTo(count, shownEvents, async () => {
			if (mine === generation) await loadMore();
		});
	}

	async function loadMore() {
		if (!next || loadingMore) return;
		const mine = generation;
		loadingMore = true;
		try {
			const page = await adminApi.listAudit({ ...query, before: next });
			if (mine !== generation) return;
			events = [...(events ?? []), ...page.events];
			next = page.next;
		} catch (error) {
			if (mine === generation) {
				handleErrorWithNotification(error, "Couldn't load more of the audit log");
			}
		} finally {
			if (mine === generation) loadingMore = false;
		}
	}

	function start(rules: PackedRules) {
		started = true;
		if (can(rules, 'server.users.read')) {
			adminApi
				.listAccounts()
				.then(list => (people = list))
				.catch(() => (people = []));
		}
	}

	$effect(() => {
		if (!started) return;
		void query;
		void load();
	});

	function clearFilters() {
		action = ANY;
		actor = ANY;
		until = undefined;
	}

	function when(event: AuditEvent): string {
		return formatDateWith(new Date(event.occurredAt * 1000), {
			month: 'short',
			day: 'numeric',
			year: 'numeric',
			hour: 'numeric',
			minute: '2-digit'
		});
	}

	const roomy = new MediaQuery('min-width: 40rem');
	let filtersOpen = $state(false);
	let activeFilters = $derived(
		[action !== ANY, actor !== ANY, until !== undefined].filter(Boolean).length
	);

	let chosenPerson = $derived(people.find(person => person.id === actor));
	let actorLabel = $derived(chosenPerson ? accountName(chosenPerson) : 'Anyone');
</script>

<svelte:head>
	<title>Audit log - VROOM Car Tracker</title>
	<meta name="description" content="What admins changed on this VROOM server" />
</svelte:head>

<AdminShell
	description="Every admin change on this server, newest first. Rows are kept forever."
	permission="server.audit.read"
	onAllowed={start}
>
	<div class="space-y-4">
		{#if showFilters && !roomy.current}
			<Button
				variant="outline"
				size="lg"
				class="w-full"
				aria-expanded={filtersOpen}
				aria-controls="audit-filters"
				onclick={() => (filtersOpen = !filtersOpen)}
			>
				<ListFilter aria-hidden="true" />
				{filtered ? `Filters (${activeFilters})` : 'Filters'}
			</Button>
		{/if}
		<div
			id="audit-filters"
			class="grid gap-3 sm:grid-cols-3"
			hidden={!showFilters || (!roomy.current && !filtersOpen)}
		>
			<div class="space-y-2">
				<Label for="audit-action">What happened</Label>
				<Select.Root type="single" bind:value={action}>
					<Select.Trigger id="audit-action" class="w-full">
						{action === ANY ? 'Anything' : AUDIT_ACTION_LABELS[action]}
					</Select.Trigger>
					<Select.Content>
						<Select.Item value={ANY} label="Anything">Anything</Select.Item>
						{#each Object.entries(AUDIT_ACTION_LABELS) as [value, label] (value)}
							<Select.Item {value} {label}>{label}</Select.Item>
						{/each}
					</Select.Content>
				</Select.Root>
			</div>
			{#if people.length > 0}
				<div class="space-y-2">
					<Label for="audit-actor">Who did it</Label>
					<Select.Root type="single" bind:value={actor}>
						<Select.Trigger id="audit-actor" class="w-full">{actorLabel}</Select.Trigger>
						<Select.Content>
							<Select.Item value={ANY} label="Anyone">Anyone</Select.Item>
							{#each people as person (person.id)}
								<Select.Item value={person.id} label={accountName(person)}>
									{accountName(person)}
								</Select.Item>
							{/each}
						</Select.Content>
					</Select.Root>
				</div>
			{/if}
			<div class="space-y-2">
				<Label for="audit-until">On or before</Label>
				<DatePicker id="audit-until" bind:value={until} placeholder="Any date" />
			</div>
		</div>
		{#if filtered}
			<Button variant="outline" size="lg" onclick={clearFilters}>Clear filters</Button>
		{/if}

		{#if loadError}
			<LoadErrorCard title="Couldn't load the audit log" message={loadError} onRetry={load} />
		{:else if !events}
			<div class="space-y-3" data-testid="audit-loading">
				{#each [0, 1, 2, 3, 4] as row (row)}
					<Skeleton class="h-14 w-full rounded-lg" />
				{/each}
			</div>
		{:else if events.length === 0}
			<p class="py-6 text-sm text-muted-foreground" data-testid="audit-empty">
				{filtered ? 'Nothing matches these filters.' : 'No admin changes yet.'}
			</p>
		{:else}
			<ul class="divide-y divide-border" data-testid="audit-list">
				{#each events as event (event.id)}
					<li class="py-3">
						<p class="text-sm font-medium wrap-break-word">{auditSentence(event)}</p>
						<p class="text-xs text-muted-foreground">
							{auditActor(event)} ·
							<time datetime={new Date(event.occurredAt * 1000).toISOString()}>{when(event)}</time>
						</p>
					</li>
				{/each}
			</ul>
			{#if next}
				<Button
					variant="outline"
					size="lg"
					class="w-full sm:w-auto"
					aria-disabled={loadingMore}
					onclick={loadMore}
				>
					{#if loadingMore}<LoaderCircle class="animate-spin" aria-hidden="true" />{/if}
					Show older
				</Button>
			{/if}
		{/if}
	</div>
</AdminShell>
