<script lang="ts">
	import { onMount } from 'svelte';
	import { ChevronRight, LoaderCircle, Plus } from '@lucide/svelte';
	import { Badge } from '#lib/components/ui/badge/index.ts';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { Skeleton } from '#lib/components/ui/skeleton/index.ts';
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import {
		Card,
		CardContent,
		CardDescription,
		CardHeader,
		CardTitle
	} from '#lib/components/ui/card/index.ts';
	import RoleEditorSheet from './RoleEditorSheet.svelte';
	import {
		permissionApi,
		type PermissionDescriptor,
		type ServerRole,
		type VehicleRole
	} from '#lib/services/permission-api.ts';
	import { appStore } from '#lib/stores/app.svelte.ts';
	import { can, type PackedRules } from '#lib/utils/permissions.ts';
	import { logLoadFailure, userFacingErrorMessage } from '#lib/utils/error-handling.ts';

	interface Props {
		rules: PackedRules;
	}

	let { rules }: Props = $props();

	const AREAS = ['Administration', 'Their own account'] as const;
	const areaOf = (d: PermissionDescriptor) => (d.scope === 'server' ? AREAS[0] : AREAS[1]);
	const DEMO_KEY = 'demo';

	let roles = $state<ServerRole[]>([]);
	let descriptors = $state<PermissionDescriptor[]>([]);
	let loading = $state(true);
	let loadError = $state<string | null>(null);
	let creating = $state(false);
	let editingId = $state<string | null>(null);
	let editorOpen = $state(false);

	let editing = $derived(roles.find(r => r.id === editingId) ?? null);
	let serverDescriptors = $derived(descriptors.filter(d => d.scope !== 'vehicle'));

	async function load() {
		loadError = null;
		try {
			[roles, descriptors] = await Promise.all([
				permissionApi.serverRoles(),
				permissionApi.descriptors()
			]);
		} catch (e) {
			logLoadFailure(e, "Couldn't load server roles");
			loadError = userFacingErrorMessage(e);
		} finally {
			loading = false;
		}
	}

	onMount(load);

	async function reload() {
		try {
			roles = await permissionApi.serverRoles();
		} catch (e) {
			appStore.showError(`Couldn't reload the roles. ${userFacingErrorMessage(e)}`);
		}
	}

	function edit(role: VehicleRole) {
		editingId = role.id;
		editorOpen = true;
	}

	async function create(name: string, copyFrom?: string) {
		if (creating) return;
		creating = true;
		try {
			const role = await permissionApi.createRole('server', name, copyFrom);
			await reload();
			if (!roles.some(r => r.id === role.id)) roles = [...roles, { ...role, holders: 0 }];
			edit(role);
		} catch (e) {
			appStore.showError(`Couldn't create the role. ${userFacingErrorMessage(e)}`);
		} finally {
			creating = false;
		}
	}

	const people = (n: number) => (n === 1 ? '1 person' : `${n} people`);
</script>

<Card variant="section" id="server-roles" role="region" aria-labelledby="server-roles-title">
	<CardHeader>
		<CardTitle level={2} id="server-roles-title" class="text-base">Roles</CardTitle>
		<CardDescription>
			What each kind of account can do on this server. Built-in roles are templates: duplicate one
			to change it.
		</CardDescription>
	</CardHeader>
	<CardContent class="space-y-3">
		{#if loading}
			<Skeleton class="h-12 w-full" />
			<Skeleton class="h-12 w-full" />
		{:else if loadError}
			<LoadErrorCard
				compact
				title="Couldn't load server roles"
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
							onclick={() => edit(role)}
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
	</CardContent>
</Card>

<RoleEditorSheet
	bind:open={editorOpen}
	role={editing}
	descriptors={serverDescriptors}
	{areaOf}
	areas={AREAS}
	holds={p => can(rules, p)}
	onChanged={reload}
	onDuplicate={editing?.key === DEMO_KEY ? undefined : role => create(`${role.name} copy`, role.id)}
/>
