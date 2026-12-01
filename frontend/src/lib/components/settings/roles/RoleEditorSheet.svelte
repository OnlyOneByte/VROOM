<script lang="ts">
	import * as Sheet from '#lib/components/ui/sheet/index.ts';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { Input } from '#lib/components/ui/input/index.ts';
	import { Label } from '#lib/components/ui/label/index.ts';
	import { Switch } from '#lib/components/ui/switch/index.ts';
	import ConfirmDialog from '#lib/components/common/ConfirmDialog.svelte';
	import { ChevronDown, Copy, LoaderCircle, Lock } from '@lucide/svelte';
	import { tick } from 'svelte';
	import { MediaQuery } from 'svelte/reactivity';
	import { appStore } from '#lib/stores/app.svelte.ts';
	import { userFacingErrorMessage } from '#lib/utils/error-handling.ts';
	import {
		permissionApi,
		type CountedRole,
		type PermissionDescriptor,
		type VehicleRole
	} from '#lib/services/permission-api.ts';

	interface Props {
		open: boolean;
		role: CountedRole | null;
		descriptors: PermissionDescriptor[];
		areaOf: (_descriptor: PermissionDescriptor) => string;
		areas: readonly string[];
		holds: (_permission: string) => boolean;
		afterDelete: HTMLElement | null;
		onChanged: () => void | Promise<void>;
		onDuplicate?: (_role: VehicleRole) => Promise<void>;
		focusName?: boolean;
	}

	let {
		open = $bindable(),
		role,
		descriptors,
		areaOf,
		areas,
		holds,
		afterDelete,
		onChanged,
		onDuplicate,
		focusName = false
	}: Props = $props();

	let deleted = false;
	function returnFocus(event: Event) {
		if (!deleted) return;
		event.preventDefault();
		afterDelete?.focus();
	}
	let lossLine = $derived(
		!role?.holders
			? 'Nobody holds it yet.'
			: role.holders === 1
				? '1 person holds it and loses what it gives them.'
				: `${role.holders} people hold it and lose what it gives them.`
	);

	const wide = new MediaQuery('min-width: 40rem');
	let saving = $state(false);
	let renaming = $state(false);
	let pending = $state<'duplicate' | null>(null);
	let name = $state('');
	let nameInput = $state<HTMLInputElement | null>(null);
	let granted = $state<string[]>([]);
	let confirmDelete = $state(false);
	let shownId = '';

	function focusNameField(event?: Event) {
		if (!focusName || !nameInput) return;
		event?.preventDefault();
		nameInput.focus();
		nameInput.select();
	}

	$effect(() => {
		if (!open) shownId = '';
		if (!open || !role) return;
		deleted = false;
		granted = [...role.permissions];
		if (role.id !== shownId) {
			const wasShowing = shownId !== '';
			shownId = role.id;
			name = role.name;
			if (wasShowing) void tick().then(() => focusNameField());
		}
	});

	const bringsIt = (id: string) =>
		descriptors.find(d => d.id !== id && granted.includes(d.id) && d.implies?.includes(id));
	const isOn = (id: string) => granted.includes(id) || !!bringsIt(id);

	let groups = $derived(
		areas
			.map(area => ({ area, rows: descriptors.filter(d => areaOf(d) === area) }))
			.filter(group => group.rows.length > 0)
	);

	function rowState(d: PermissionDescriptor) {
		const via = bringsIt(d.id);
		if (role?.builtIn) return { locked: true, detail: '' };
		if (!d.grantable) return { locked: true, detail: 'No role can hold this' };
		if (via) return { locked: true, detail: `Comes with "${via.label}"` };
		if (!holds(d.id) && !granted.includes(d.id)) {
			return { locked: true, detail: "You can't grant what you don't hold" };
		}
		return { locked: false, detail: '' };
	}

	async function run(work: () => Promise<void>, failure: string) {
		if (saving) return;
		saving = true;
		try {
			await work();
			await onChanged();
		} catch (error) {
			appStore.showError(`${failure} ${userFacingErrorMessage(error)}`);
			if (role) granted = [...role.permissions];
		} finally {
			saving = false;
			pending = null;
		}
	}

	function toggle(row: PermissionDescriptor, on: boolean) {
		const id = row.id;
		if (!role || saving || rowState(row).locked || on === granted.includes(id)) return;
		const next = on ? [...granted, id] : granted.filter(p => p !== id);
		granted = next;
		const roleId = role.id;
		void run(() => permissionApi.setRolePermissions(roleId, next), "Couldn't save that change.");
	}

	async function saveName() {
		if (!role) return;
		const trimmed = name.trim();
		if (!trimmed) {
			name = role.name;
			return;
		}
		if (renaming || trimmed === role.name) return;
		const saved = role.name;
		renaming = true;
		try {
			await permissionApi.renameRole(role.id, trimmed);
			await onChanged();
		} catch (error) {
			appStore.showError(`Couldn't rename the role. ${userFacingErrorMessage(error)}`);
			name = saved;
		} finally {
			renaming = false;
		}
	}

	function nameKeys(event: KeyboardEvent) {
		if (event.key === 'Enter') {
			event.preventDefault();
			void saveName();
		} else if (event.key === 'Escape' && role && name !== role.name) {
			event.preventDefault();
			event.stopPropagation();
			name = role.name;
		}
	}

	async function duplicate() {
		if (!role || !onDuplicate || saving) return;
		saving = true;
		pending = 'duplicate';
		try {
			await onDuplicate(role);
		} finally {
			saving = false;
			pending = null;
		}
	}

	async function remove() {
		if (!role) return;
		const roleId = role.id;
		try {
			await permissionApi.deleteRole(roleId);
		} catch (error) {
			appStore.showError(`Couldn't delete the role. ${userFacingErrorMessage(error)}`);
			throw error;
		}
		deleted = true;
		open = false;
		appStore.showSuccess(`Deleted ${role.name}`);
		await onChanged();
	}
</script>

<Sheet.Root bind:open>
	<Sheet.Content
		side={wide.current ? 'right' : 'bottom'}
		class={wide.current ? 'overflow-y-auto sm:max-w-md' : 'max-h-[90vh] overflow-y-auto'}
		onOpenAutoFocus={focusNameField}
		onCloseAutoFocus={returnFocus}
	>
		{#if role}
			<Sheet.Header>
				<Sheet.Title>{role.name}</Sheet.Title>
				<Sheet.Description>
					{role.builtIn
						? 'A built-in role: a template you can read but not change.'
						: 'Changes apply at once to everyone who holds this role.'}
				</Sheet.Description>
			</Sheet.Header>

			<div class="space-y-6 px-4 pb-6" aria-busy={saving || renaming}>
				{#if role.builtIn && onDuplicate}
					<Button
						variant="outline"
						class="h-10"
						aria-busy={pending === 'duplicate'}
						aria-disabled={saving || undefined}
						onclick={duplicate}
					>
						{#if pending === 'duplicate'}
							<LoaderCircle class="h-4 w-4 animate-spin" />
						{:else}
							<Copy class="h-4 w-4" />
						{/if}
						Duplicate {role.name}
					</Button>
				{:else if role.builtIn}
					<p class="text-sm text-muted-foreground">
						This role belongs to the demo garage and can't be copied.
					</p>
				{:else}
					<div class="space-y-1.5">
						<Label for="role-name">Name</Label>
						<Input
							id="role-name"
							bind:ref={nameInput}
							bind:value={name}
							maxlength={50}
							required
							enterkeyhint="done"
							onblur={() => void saveName()}
							onkeydown={nameKeys}
						/>
					</div>
				{/if}

				<section aria-labelledby="role-permissions">
					<h3 id="role-permissions" class="mb-2 text-sm font-medium">Permissions</h3>
					<div class="divide-y rounded-md border">
						{#each groups as group, index (group.area)}
							{@const on = group.rows.filter(r => isOn(r.id)).length}
							<details class="group" open={index === 0}>
								<summary
									class="flex min-h-11 cursor-pointer list-none items-center justify-between gap-2 px-3 text-sm font-medium"
								>
									<span>{group.area}</span>
									<span class="flex items-center gap-2 text-xs text-muted-foreground">
										{on} of {group.rows.length} on
										<ChevronDown class="h-4 w-4 transition-transform group-open:rotate-180" />
									</span>
								</summary>
								<ul class="divide-y px-3">
									{#each group.rows as row (row.id)}
										{@const state = rowState(row)}
										<li class="flex min-h-12 items-center justify-between gap-3 py-2">
											<div class="min-w-0 flex-1">
												<p class="text-sm font-medium" id="perm-{row.id}">{row.label}</p>
												{#if state.detail}
													<p
														class="flex items-center gap-1 text-xs text-muted-foreground"
														id="perm-{row.id}-why"
													>
														<Lock class="h-3 w-3 shrink-0" aria-hidden="true" />{state.detail}
													</p>
												{/if}
											</div>
											<Switch
												aria-labelledby="perm-{row.id}"
												aria-describedby={state.detail ? `perm-${row.id}-why` : undefined}
												disabled={role.builtIn}
												aria-disabled={state.locked || saving || undefined}
												class={state.locked
													? 'aria-disabled:cursor-not-allowed aria-disabled:opacity-50'
													: 'aria-disabled:cursor-wait'}
												bind:checked={() => isOn(row.id), v => toggle(row, v)}
											/>
										</li>
									{/each}
								</ul>
							</details>
						{/each}
					</div>
				</section>

				{#if !role.builtIn}
					<Button
						variant="ghost"
						class="h-10 text-destructive"
						onclick={() => (confirmDelete = true)}
					>
						Delete {role.name}
					</Button>
				{/if}
			</div>
		{/if}
	</Sheet.Content>
</Sheet.Root>

<ConfirmDialog
	bind:open={confirmDelete}
	title="Delete {role?.name ?? 'this role'}?"
	description="{lossLine} This can't be undone."
	confirmLabel="Delete"
	destructive
	onConfirm={remove}
	onCloseAutoFocus={returnFocus}
/>
