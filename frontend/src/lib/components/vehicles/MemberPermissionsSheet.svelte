<script lang="ts">
	import * as Sheet from '#lib/components/ui/sheet/index.ts';
	import * as Select from '#lib/components/ui/select/index.ts';
	import { Badge } from '#lib/components/ui/badge/index.ts';
	import { Skeleton } from '#lib/components/ui/skeleton/index.ts';
	import Segmented from '#lib/components/common/Segmented.svelte';
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import { X } from '@lucide/svelte';
	import { appStore } from '#lib/stores/app.svelte.ts';
	import { userFacingErrorMessage } from '#lib/utils/error-handling.ts';
	import { MediaQuery } from 'svelte/reactivity';
	import {
		permissionApi,
		type PermissionDescriptor,
		type VehiclePerson,
		type VehicleRole
	} from '#lib/services/permission-api.ts';

	interface Props {
		open: boolean;
		vehicleId: string;
		vehicleName: string;
		userId: string;
		name: string;
	}

	let { open = $bindable(), vehicleId, vehicleName, userId, name }: Props = $props();

	type Choice = 'deny' | 'default' | 'allow';
	const CHOICES = [
		{ value: 'deny', label: 'Deny' },
		{ value: 'default', label: 'Default' },
		{ value: 'allow', label: 'Allow' }
	] as const;
	const SHARE_ROLE_KEYS = new Set(['editor', 'viewer']);

	let loading = $state(false);
	let loadError = $state<string | null>(null);
	let saving = $state<string | null>(null);
	let person = $state<VehiclePerson | null>(null);
	let descriptors = $state<PermissionDescriptor[]>([]);
	let roles = $state<VehicleRole[]>([]);
	const wide = new MediaQuery('min-width: 40rem');

	let rows = $derived(
		descriptors
			.filter(d => d.scope === 'vehicle' && d.grantable)
			.sort((a, b) => Number(Boolean(b.sensitive)) - Number(Boolean(a.sensitive)))
	);
	let roleName = $derived(new Map(roles.map(r => [r.id, r.name])));
	let addable = $derived(
		roles.filter(
			r => !(r.key && SHARE_ROLE_KEYS.has(r.key)) && !person?.roles.some(h => h.id === r.id)
		)
	);

	async function load() {
		loading = true;
		loadError = null;
		try {
			const [people, all, vehicleRoles] = await Promise.all([
				permissionApi.people(vehicleId),
				permissionApi.descriptors(),
				permissionApi.vehicleRoles()
			]);
			person = people.find(p => p.userId === userId) ?? null;
			descriptors = all;
			roles = vehicleRoles;
			if (!person) loadError = `${name} no longer has access to this car.`;
		} catch (error) {
			loadError = userFacingErrorMessage(error);
		} finally {
			loading = false;
		}
	}

	$effect(() => {
		if (open) void load();
	});

	const choiceOf = (permission: string): Choice =>
		person?.overrides.find(o => o.permission === permission)?.effect ?? 'default';

	function stateOf(permission: string): { on: boolean; detail: string } {
		const granted = person?.permissions.find(p => p.permission === permission);
		const choice = choiceOf(permission);
		if (choice === 'deny') return { on: false, detail: `Denied just for ${name}` };
		if (!granted) return { on: false, detail: 'Off: no role gives it' };
		if (granted.via === 'override') return { on: true, detail: `Allowed just for ${name}` };
		const from = granted.roleIds.map(id => roleName.get(id) ?? 'a role');
		return { on: true, detail: `On from ${from.join(' and ')}` };
	}

	async function save(action: string, run: () => Promise<void>) {
		saving = action;
		try {
			await run();
			person = (await permissionApi.people(vehicleId)).find(p => p.userId === userId) ?? null;
		} catch (error) {
			appStore.showError(`Couldn't save that change. ${userFacingErrorMessage(error)}`);
		} finally {
			saving = null;
		}
	}

	function choose(permission: string, choice: Choice) {
		void save(permission, () =>
			choice === 'default'
				? permissionApi.clearOverride(vehicleId, userId, permission)
				: permissionApi.setOverride(vehicleId, userId, permission, choice)
		);
	}
</script>

<Sheet.Root bind:open>
	<Sheet.Content
		side={wide.current ? 'right' : 'bottom'}
		class="max-h-[90vh] overflow-y-auto sm:max-w-md"
	>
		<Sheet.Header>
			<Sheet.Title>{name}</Sheet.Title>
			<Sheet.Description>
				On {vehicleName}. Roles add up; a setting just for {name} wins over every role.
			</Sheet.Description>
		</Sheet.Header>

		<div class="space-y-6 px-4 pb-6">
			{#if loading && !person}
				<Skeleton class="h-10 w-full" />
				<Skeleton class="h-40 w-full" />
			{:else if loadError}
				<LoadErrorCard title="Couldn't load {name}'s access" message={loadError} onRetry={load} />
			{:else if person}
				<section aria-labelledby="member-roles">
					<h3 id="member-roles" class="mb-2 text-sm font-medium">Roles</h3>
					<div class="flex flex-wrap items-center gap-2">
						{#each person.roles as role (role.id)}
							<Badge variant="outline" class="h-10 gap-1 px-3 text-sm">
								{role.name}
								{#if !(role.key && SHARE_ROLE_KEYS.has(role.key))}
									<button
										type="button"
										class="inline-flex size-10 items-center justify-center rounded-full"
										aria-label="Remove the {role.name} role"
										disabled={saving !== null}
										onclick={() =>
											save(`role:${role.id}`, () =>
												permissionApi.removeRole(vehicleId, userId, role.id)
											)}
									>
										<X class="h-4 w-4" />
									</button>
								{/if}
							</Badge>
						{/each}
						{#if addable.length > 0}
							<Select.Root
								type="single"
								value=""
								onValueChange={id =>
									save(`role:${id}`, () => permissionApi.addRole(vehicleId, userId, id))}
							>
								<Select.Trigger class="w-[140px]" aria-label="Add a role for {name}">
									Add role
								</Select.Trigger>
								<Select.Content>
									{#each addable as role (role.id)}
										<Select.Item value={role.id} label={role.name}>{role.name}</Select.Item>
									{/each}
								</Select.Content>
							</Select.Root>
						{/if}
					</div>
					<p class="mt-2 text-xs text-muted-foreground">
						Change Viewer or Editor from the access level in the Share dialog.
					</p>
				</section>

				<section aria-labelledby="member-permissions">
					<h3 id="member-permissions" class="mb-1 text-sm font-medium">Just for {name}</h3>
					<ul class="divide-y">
						{#each rows as row (row.id)}
							{@const state = stateOf(row.id)}
							<li class="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between">
								<div class="min-w-0 flex-1">
									<p class="text-sm font-medium">{row.label}</p>
									<p class="text-xs text-muted-foreground">{state.detail}</p>
								</div>
								<div class="flex items-center justify-between gap-2">
									<Segmented
										value={choiceOf(row.id)}
										options={CHOICES}
										label="{row.label} for {name}"
										onValueChange={choice => choose(row.id, choice)}
									/>
									<Badge variant={state.on ? 'ok' : 'outline'} class="w-12 justify-center">
										{state.on ? 'On' : 'Off'}
									</Badge>
								</div>
							</li>
						{/each}
					</ul>
					<p class="mt-3 text-xs text-muted-foreground">
						Order: Deny always wins, then Allow, then whatever {name}'s roles give. Only you can
						transfer or delete the car.
					</p>
				</section>
			{/if}
		</div>
	</Sheet.Content>
</Sheet.Root>
