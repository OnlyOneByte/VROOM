<script lang="ts">
	import { onMount } from 'svelte';
	import { ChevronRight, LoaderCircle, Plus } from '@lucide/svelte';
	import { Badge } from '#lib/components/ui/badge/index.ts';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { Skeleton } from '#lib/components/ui/skeleton/index.ts';
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import RoleEditorSheet from './RoleEditorSheet.svelte';
	import {
		permissionApi,
		type CountedRole,
		type PermissionDescriptor,
		type VehicleRole
	} from '#lib/services/permission-api.ts';
	import { appStore } from '#lib/stores/app.svelte.ts';
	import { logLoadFailure, userFacingErrorMessage } from '#lib/utils/error-handling.ts';

	interface Props {
		scope: 'server' | 'vehicle';
		areas: readonly string[];
		areaOf: (_descriptor: PermissionDescriptor) => string;
		offers: (_descriptor: PermissionDescriptor) => boolean;
		holds: (_permission: string) => boolean;
	}

	let { scope, areas, areaOf, offers, holds }: Props = $props();

	const DEMO_KEY = 'demo';

	let roles = $state<CountedRole[]>([]);
	let descriptors = $state<PermissionDescriptor[]>([]);
	let loading = $state(true);
	let loadError = $state<string | null>(null);
	let creating = $state(false);
	let editingId = $state<string | null>(null);
	let createdId = $state<string | null>(null);
	let editorOpen = $state(false);
	let newRoleButton = $state<HTMLElement | null>(null);

	let editing = $derived(roles.find(r => r.id === editingId) ?? null);
	let offered = $derived(descriptors.filter(offers));

	async function load() {
		loadError = null;
		try {
			[roles, descriptors] = await Promise.all([
				permissionApi.roles(scope),
				permissionApi.descriptors()
			]);
		} catch (e) {
			logLoadFailure(e, "Couldn't load roles");
			loadError = userFacingErrorMessage(e);
		} finally {
			loading = false;
		}
	}

	onMount(load);

	async function reload() {
		try {
			roles = await permissionApi.roles(scope);
		} catch (e) {
			appStore.showError(`Couldn't reload the roles. ${userFacingErrorMessage(e)}`);
		}
	}

	function edit(role: VehicleRole) {
		editingId = role.id;
		editorOpen = true;
	}

	const NAME_LIMIT = 50;

	function freeName(base: string): string {
		const taken = new Set(roles.map(r => r.name.toLowerCase()));
		if (!taken.has(base.toLowerCase())) return base;
		const numbered = (n: number) => `${base.slice(0, NAME_LIMIT - ` ${n}`.length).trimEnd()} ${n}`;
		let n = 2;
		while (taken.has(numbered(n).toLowerCase())) n += 1;
		return numbered(n);
	}

	async function create(base: string, copyFrom?: string) {
		if (creating) return;
		creating = true;
		try {
			const role = await permissionApi.createRole(scope, freeName(base), copyFrom);
			await reload();
			if (!roles.some(r => r.id === role.id)) roles = [...roles, { ...role, holders: 0 }];
			createdId = role.id;
			edit(role);
		} catch (e) {
			appStore.showError(`Couldn't create the role. ${userFacingErrorMessage(e)}`);
		} finally {
			creating = false;
		}
	}

	const people = (n: number) => (n === 1 ? '1 person' : `${n} people`);
</script>

{#if loading}
	<Skeleton class="h-12 w-full" />
	<Skeleton class="h-12 w-full" />
{:else if loadError}
	<LoadErrorCard
		compact
		title={scope === 'server' ? "Couldn't load server roles" : "Couldn't load your roles"}
		message={loadError}
		onRetry={load}
	/>
{:else}
	<ul class="divide-y rounded-md border">
		{#each roles as role (role.id)}
			<li>
				<button
					type="button"
					class="flex min-h-12 w-full items-center gap-3 px-3 py-2 text-left outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
					onclick={() => {
						createdId = null;
						edit(role);
					}}
				>
					<span class="min-w-0 flex-1">
						<span class="block truncate text-sm font-medium">{role.name}</span>
						<span class="block text-xs text-muted-foreground">
							{people(role.holders)} · {role.permissions.length} permissions
						</span>
					</span>
					{#if role.builtIn}<Badge variant="outline">Built-in</Badge>{/if}
					<ChevronRight class="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
				</button>
			</li>
		{/each}
	</ul>
	<Button
		variant="outline"
		class="h-10"
		aria-busy={creating}
		aria-disabled={creating || undefined}
		bind:ref={newRoleButton}
		onclick={() => create('New role')}
	>
		{#if creating}
			<LoaderCircle class="h-4 w-4 animate-spin" />
		{:else}
			<Plus class="h-4 w-4" />
		{/if}
		New role
	</Button>
{/if}

<RoleEditorSheet
	bind:open={editorOpen}
	role={editing}
	descriptors={offered}
	{areaOf}
	{areas}
	{holds}
	afterDelete={newRoleButton}
	focusName={editingId !== null && editingId === createdId}
	onChanged={reload}
	onDuplicate={editing?.key === DEMO_KEY ? undefined : role => create(role.name, role.id)}
/>
