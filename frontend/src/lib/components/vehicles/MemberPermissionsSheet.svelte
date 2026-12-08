<script lang="ts">
	import * as Sheet from '#lib/components/ui/sheet/index.ts';
	import * as Select from '#lib/components/ui/select/index.ts';
	import { Skeleton } from '#lib/components/ui/skeleton/index.ts';
	import Segmented from '#lib/components/common/Segmented.svelte';
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import { ArrowLeft, ChevronDown, LoaderCircle, X } from '@lucide/svelte';
	import { appStore } from '#lib/stores/app.svelte.ts';
	import { authStore } from '#lib/stores/auth.svelte.ts';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { userFacingErrorMessage } from '#lib/utils/error-handling.ts';
	import { explainer } from '#lib/utils/permission-explain.ts';
	import { AREA_ORDER, areaOf, groupByArea } from '#lib/utils/permission-areas.ts';
	import { tick } from 'svelte';
	import { MediaQuery } from 'svelte/reactivity';
	import { SHARE_LEVELS } from '#lib/types/index.ts';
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
		{ value: 'default', label: 'Role default' },
		{ value: 'allow', label: 'Allow' },
		{ value: 'deny', label: 'Block' }
	] as const;
	const SHARE_ROLE_KEYS = new Set<string>(SHARE_LEVELS);

	let loading = $state(false);
	let loadError = $state<string | null>(null);
	let saving = $state(false);
	let openAtLoad = $state<string[]>([]);
	let roleChoice = $state('');
	let person = $state<VehiclePerson | null>(null);
	let descriptors = $state<PermissionDescriptor[]>([]);
	let roles = $state<VehicleRole[]>([]);
	let rolesHeading = $state<HTMLElement | null>(null);
	let view = $state<'person' | 'library'>('person');
	let reloadingRoles = $state(false);
	let rolesRequest = 0;
	let ownsCar = $state(false);
	let libraryHeading = $state<HTMLElement | null>(null);
	let libraryButton = $state<HTMLElement | null>(null);
	const wide = new MediaQuery('min-width: 40rem');

	let explain = $derived(explainer(descriptors));
	let level = $derived(person?.roles.find(r => r.key && SHARE_ROLE_KEYS.has(r.key))?.name);
	let article = $derived(/^[AEIOU]/.test(level ?? '') ? 'an' : 'a');
	let extraRoles = $derived(
		person?.roles.filter(r => !(r.key && SHARE_ROLE_KEYS.has(r.key))).map(r => r.name) ?? []
	);
	let groups = $derived(
		groupByArea(descriptors.filter(d => d.scope === 'vehicle' && d.grantable)).map(group => ({
			...group,
			sensitive: group.rows.some(r => r.sensitive)
		}))
	);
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
		view = 'person';
		try {
			const [everyone, all, vehicleRoles] = await Promise.all([
				permissionApi.people(vehicleId),
				permissionApi.descriptors(),
				permissionApi.vehicleRoles()
			]);
			person = everyone.find(p => p.userId === userId) ?? null;
			ownsCar = everyone.some(p => p.owner && p.userId === authStore.user?.id);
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

	async function showLibrary(next: 'person' | 'library') {
		view = next;
		await tick();
		(next === 'library' ? libraryHeading : libraryButton)?.focus();
		if (next !== 'person') return;
		const request = ++rolesRequest;
		reloadingRoles = true;
		try {
			const nextRoles = await permissionApi.vehicleRoles();
			const nextPerson = await findPerson();
			if (request !== rolesRequest) return;
			roles = nextRoles;
			person = nextPerson ?? person;
		} catch (error) {
			if (request === rolesRequest) {
				appStore.showError(`Couldn't reload the roles. ${userFacingErrorMessage(error)}`);
			}
		} finally {
			if (request === rolesRequest) reloadingRoles = false;
		}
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
		class={wide.current ? 'overflow-y-auto sm:max-w-xl' : 'max-h-[90vh] overflow-y-auto'}
	>
		<Sheet.Header>
			<Sheet.Title>{name}</Sheet.Title>
			<Sheet.Description>
				{#if level && extraRoles.length > 0}
					{name} is {article} <strong>{level}</strong> on {vehicleName}, with the
					{new Intl.ListFormat('en', { type: 'conjunction' }).format(extraRoles)}
					{extraRoles.length > 1 ? 'roles' : 'role'} too. Change a single permission below to give
					{name} more or less than their roles do.
				{:else if level}
					{name} is {article} <strong>{level}</strong> on {vehicleName}. Change a single permission
					below to give {name} more or less than {level}s get.
				{:else}
					On {vehicleName}. Change a single permission below to give {name} more or less than their roles
					do.
				{/if}
			</Sheet.Description>
		</Sheet.Header>

		<div class="space-y-6 px-4 pb-6" aria-busy={saving}>
			{#if loading && !person}
				<Skeleton class="h-10 w-full" />
				<Skeleton class="h-40 w-full" />
			{:else if loadError}
				<LoadErrorCard title="Couldn't load {name}'s access" message={loadError} onRetry={load} />
			{:else if person && view === 'library'}
				<section aria-labelledby="vehicle-role-library" class="space-y-3">
					<Button variant="ghost" class="h-10 -ml-2" onclick={() => showLibrary('person')}>
						<ArrowLeft class="h-4 w-4" />
						Back to {name}
					</Button>
					<h3
						id="vehicle-role-library"
						class="w-fit rounded-sm text-sm font-medium outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
						tabindex="-1"
						bind:this={libraryHeading}
					>
						Your roles
					</h3>
					<p class="text-sm text-muted-foreground">
						Roles you make here can be given to anyone on any of your cars. Built-in roles are
						templates: duplicate one to change it.
					</p>
					{#await import('#lib/components/settings/roles/RoleLibrary.svelte')}
						<Skeleton class="h-24 w-full" />
					{:then { default: RoleLibrary }}
						<RoleLibrary
							scope="vehicle"
							areas={AREA_ORDER}
							{areaOf}
							offers={d => d.scope === 'vehicle' && d.grantable}
							holds={() => true}
						/>
					{:catch}
						<LoadErrorCard
							compact
							title="Couldn't load your roles"
							message="Check your connection, then reload the page."
							onRetry={() => location.reload()}
						/>
					{/await}
				</section>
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
							<span class="inline-flex h-10 items-center gap-1 rounded-md bg-muted px-3 text-sm">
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
							</span>
						{/each}
						<span class="sr-only" role="status">{reloadingRoles ? 'Loading roles' : ''}</span>
						{#if reloadingRoles}
							<span
								class="inline-flex h-10 items-center gap-2 px-3 text-sm text-muted-foreground"
								aria-hidden="true"
							>
								<LoaderCircle class="h-4 w-4 animate-spin" />
								Loading roles…
							</span>
						{:else if addable.length > 0}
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
						Change Viewer, Editor or Co-owner with the access level on the People tab.
					</p>
					{#if ownsCar}
						<Button
							variant="outline"
							class="mt-3 h-10"
							bind:ref={libraryButton}
							onclick={() => showLibrary('library')}
						>
							Make or change your roles
						</Button>
					{/if}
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
										{#if changed > 0}{changed} changed{/if}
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
												<p
													id="result-{row.id}"
													class="text-xs text-muted-foreground"
													aria-live="polite"
												>
													{state.detail}
												</p>
											</div>
											<Segmented
												value={choiceOf(row.id)}
												options={CHOICES}
												label="{row.label} for {name}"
												describedby="result-{row.id}"
												readonly={saving}
												onValueChange={choice => choose(row.id, choice)}
											/>
										</li>
									{/each}
								</ul>
							</details>
						{/each}
					</div>
					<p class="mt-3 text-xs text-muted-foreground">
						Only the owner can transfer or delete the car.
					</p>
				</section>
			{/if}
		</div>
	</Sheet.Content>
</Sheet.Root>
