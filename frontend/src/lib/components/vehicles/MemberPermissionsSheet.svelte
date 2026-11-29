<script lang="ts">
	import * as Sheet from '#lib/components/ui/sheet/index.ts';
	import * as Select from '#lib/components/ui/select/index.ts';
	import { Badge } from '#lib/components/ui/badge/index.ts';
	import { Skeleton } from '#lib/components/ui/skeleton/index.ts';
	import Segmented from '#lib/components/common/Segmented.svelte';
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import { ChevronDown, X } from '@lucide/svelte';
	import { appStore } from '#lib/stores/app.svelte.ts';
	import { userFacingErrorMessage } from '#lib/utils/error-handling.ts';
	import { explainer } from '#lib/utils/permission-explain.ts';
	import { tick } from 'svelte';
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
	const AREAS: Record<string, string> = {
		financing: 'Loan',
		insurance: 'Insurance',
		expense: 'Expenses',
		odometer: 'Odometer',
		trip: 'Trips',
		reminder: 'Reminders',
		photo: 'Photos',
		driver: 'Drivers',
		driver_stats: 'Drivers',
		share: 'People',
		community: 'Community',
		assistant: 'Assistant'
	};

	let loading = $state(false);
	let loadError = $state<string | null>(null);
	let saving = $state(false);
	let openAtLoad = $state<string[]>([]);
	let roleChoice = $state('');
	let person = $state<VehiclePerson | null>(null);
	let descriptors = $state<PermissionDescriptor[]>([]);
	let roles = $state<VehicleRole[]>([]);
	let rolesHeading = $state<HTMLElement | null>(null);
	const wide = new MediaQuery('min-width: 40rem');

	let explain = $derived(explainer(descriptors));
	const areaOf = (d: PermissionDescriptor) => AREAS[d.id.split('.')[1] ?? ''] ?? 'Car';
	let groups = $derived.by(() => {
		const rows = descriptors.filter(d => d.scope === 'vehicle' && d.grantable);
		return [...new Set([...Object.values(AREAS), 'Car'])]
			.map(area => ({ area, rows: rows.filter(d => areaOf(d) === area) }))
			.filter(group => group.rows.length > 0)
			.map(group => ({ ...group, sensitive: group.rows.some(r => r.sensitive) }));
	});
	let addable = $derived(
		roles.filter(
			r => !(r.key && SHARE_ROLE_KEYS.has(r.key)) && !person?.roles.some(h => h.id === r.id)
		)
	);

	const findPerson = async () =>
		(await permissionApi.people(vehicleId)).find(p => p.userId === userId) ?? null;

	async function load() {
		loading = true;
		loadError = null;
		person = null;
		try {
			const [found, all, vehicleRoles] = await Promise.all([
				findPerson(),
				permissionApi.descriptors(),
				permissionApi.vehicleRoles()
			]);
			person = found;
			descriptors = all;
			roles = vehicleRoles;
			openAtLoad = groups.filter(g => g.sensitive || changedIn(g.rows) > 0).map(g => g.area);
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
	const changedIn = (rows: PermissionDescriptor[]) =>
		rows.filter(r => choiceOf(r.id) !== 'default').length;

	async function save(run: () => Promise<void>) {
		if (saving) return;
		saving = true;
		try {
			await run();
		} catch (error) {
			appStore.showError(`Couldn't save that change. ${userFacingErrorMessage(error)}`);
		}
		try {
			person = await findPerson();
			if (!person) loadError = `${name} no longer has access to this car.`;
		} catch (error) {
			loadError = `Couldn't reload ${name}'s access. ${userFacingErrorMessage(error)}`;
		} finally {
			saving = false;
		}
	}

	async function pickRole(roleId: string) {
		roleChoice = '';
		if (!roleId) return;
		if (saving) {
			appStore.addNotification({
				type: 'info',
				message: `Wait for the last change to save, then add the role again.`
			});
			return;
		}
		await save(() => permissionApi.addRole(vehicleId, userId, roleId));
		if (addable.length > 0) return;
		await tick();
		rolesHeading?.focus();
	}

	function choose(permission: string, choice: Choice) {
		void save(() =>
			choice === 'default'
				? permissionApi.clearOverride(vehicleId, userId, permission)
				: permissionApi.setOverride(vehicleId, userId, permission, choice)
		);
	}
</script>

<Sheet.Root bind:open>
	<Sheet.Content
		side={wide.current ? 'right' : 'bottom'}
		class={wide.current ? 'overflow-y-auto sm:max-w-md' : 'max-h-[90vh] overflow-y-auto'}
	>
		<Sheet.Header>
			<Sheet.Title>{name}</Sheet.Title>
			<Sheet.Description>
				On {vehicleName}. Roles add up; a setting just for {name} wins over every role.
			</Sheet.Description>
		</Sheet.Header>

		<div class="space-y-6 px-4 pb-6" aria-busy={saving}>
			{#if loading && !person}
				<Skeleton class="h-10 w-full" />
				<Skeleton class="h-40 w-full" />
			{:else if loadError}
				<LoadErrorCard title="Couldn't load {name}'s access" message={loadError} onRetry={load} />
			{:else if person}
				<section aria-labelledby="member-roles">
					<h3
						id="member-roles"
						class="mb-2 w-fit rounded-sm text-sm font-medium outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
						tabindex="-1"
						bind:this={rolesHeading}
					>
						Roles
					</h3>
					<div class="flex flex-wrap items-center gap-2">
						{#each person.roles as role (role.id)}
							<Badge variant="outline" class="h-10 gap-1 px-3 text-sm">
								{role.name}
								{#if !(role.key && SHARE_ROLE_KEYS.has(role.key))}
									<button
										type="button"
										class="inline-flex size-10 items-center justify-center rounded-full aria-disabled:cursor-wait"
										aria-label="Remove the {role.name} role"
										aria-disabled={saving || undefined}
										onclick={() => save(() => permissionApi.removeRole(vehicleId, userId, role.id))}
									>
										<X class="h-4 w-4" />
									</button>
								{/if}
							</Badge>
						{/each}
						{#if addable.length > 0}
							<Select.Root type="single" bind:value={roleChoice} onValueChange={pickRole}>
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
					<h3 id="member-permissions" class="mb-2 text-sm font-medium">Just for {name}</h3>
					<div class="divide-y rounded-md border">
						{#each groups as group (group.area)}
							{@const changed = changedIn(group.rows)}
							<details class="group" open={openAtLoad.includes(group.area)}>
								<summary
									class="flex min-h-11 cursor-pointer list-none items-center justify-between gap-2 px-3 text-sm font-medium"
								>
									<span>{group.area}</span>
									<span class="flex items-center gap-2 text-xs text-muted-foreground">
										{#if changed > 0}{changed} set just for {name}{/if}
										<ChevronDown class="h-4 w-4 transition-transform group-open:rotate-180" />
									</span>
								</summary>
								<ul class="divide-y px-3">
									{#each group.rows as row (row.id)}
										{@const state = explain(person, row.id, name)}
										<li
											class="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between"
										>
											<div class="min-w-0 flex-1">
												<p class="text-sm font-medium">{row.label}</p>
												<p class="text-xs text-muted-foreground">{state.detail}</p>
											</div>
											<div class="flex items-center justify-between gap-2">
												<Segmented
													value={choiceOf(row.id)}
													options={CHOICES}
													label="{row.label} for {name}"
													readonly={saving}
													onValueChange={choice => choose(row.id, choice)}
												/>
												<Badge variant={state.on ? 'ok' : 'outline'} class="w-12 justify-center">
													{state.on ? 'On' : 'Off'}
												</Badge>
											</div>
										</li>
									{/each}
								</ul>
							</details>
						{/each}
					</div>
					<p class="mt-3 text-xs text-muted-foreground">
						Order: Deny always wins, then Allow, then whatever {name}'s roles give. Only you can
						transfer or delete the car.
					</p>
				</section>
			{/if}
		</div>
	</Sheet.Content>
</Sheet.Root>
