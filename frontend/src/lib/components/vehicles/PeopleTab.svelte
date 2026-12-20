<script lang="ts">
	import { untrack } from 'svelte';
	import { snapshot } from '$app/navigation';
	import * as Card from '#lib/components/ui/card/index.ts';
	import * as Collapsible from '#lib/components/ui/collapsible/index.ts';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { Skeleton } from '#lib/components/ui/skeleton/index.ts';
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import ConfirmDialog from '#lib/components/common/ConfirmDialog.svelte';
	import { Check, ChevronDown, LogOut, UserPlus } from '@lucide/svelte';
	import ShareList from './ShareList.svelte';
	import TransferNotices from './TransferNotices.svelte';
	import type { TransferOverview } from '#lib/types/index.ts';
	import InitialsAvatar from '#lib/components/common/InitialsAvatar.svelte';
	import { toast } from 'svelte-sonner';
	import { permissionApi } from '#lib/services/permission-api.ts';
	import { shareApi } from '#lib/services/share-api.ts';
	import { appStore } from '#lib/stores/app.svelte.ts';
	import { userFacingErrorMessage } from '#lib/utils/error-handling.ts';
	import { groupByArea } from '#lib/utils/permission-areas.ts';
	import { SHARE_LEVELS, type SharedAccess, type ShareLevel } from '#lib/types/index.ts';

	interface Props {
		vehicleId: string;
		vehicleName: string;
		sharedAccess?: SharedAccess;
		onShare: () => void;
		onLeft: () => void;
		shareOpen?: boolean;
		managesSharing?: boolean;
		seesFinancials?: boolean;
		onOwnerChanged?: () => void;
		archived?: boolean;
	}

	let {
		vehicleId,
		vehicleName,
		sharedAccess,
		onShare,
		onLeft,
		shareOpen = false,
		managesSharing = false,
		seesFinancials = false,
		onOwnerChanged,
		archived = false
	}: Props = $props();

	let notices = $state<TransferNotices | null>(null);
	let transfers = $state<TransferOverview | null>(null);
	let handOver = $derived(
		!archived &&
			transfers && {
				rules: transfers.rules,
				offered: transfers.offers.some(
					o => o.vehicleId === vehicleId && o.direction === 'outgoing'
				),
				earlierCopy: transfers.photoCopies.find(
					c => c.vehicleId === vehicleId && c.direction === 'incoming'
				)
			}
	);

	let list = $state<ShareList | null>(null);
	let shareWasOpen = false;
	$effect(() => {
		if (shareOpen) shareWasOpen = true;
		else if (shareWasOpen) {
			shareWasOpen = false;
			untrack(() => void list?.load());
		}
	});

	let isOwner = $derived(!sharedAccess);
	let manages = $derived(managesSharing);

	type Person = {
		displayName: string | null;
		owner: boolean;
		you: boolean;
		roles: { name: string }[];
	};
	const OWN_ACCESS: Record<ShareLevel, string> = {
		viewer: "You're a Viewer. Viewers can see this car's entries, but not change them.",
		editor: "You're an Editor. Editors can add and edit entries, log trips and add photos.",
		co_owner:
			"You're a Co-owner. Co-owners can do almost everything here, but can't add co-owners or delete the car."
	};
	type Capabilities = Awaited<ReturnType<typeof permissionApi.capabilities>>;
	let people = $state<Person[]>([]);
	let capabilities = $state<Capabilities | null>(null);
	let loadError = $state<string | null>(null);
	let loading = $state(true);

	async function load() {
		loading = true;
		try {
			[people, capabilities] = await Promise.all([
				permissionApi.people(vehicleId),
				permissionApi.capabilities()
			]);
			loadError = null;
		} catch (error) {
			loadError = userFacingErrorMessage(error);
		} finally {
			loading = false;
		}
	}

	let loadedFor = '';
	$effect(() => {
		if (!vehicleId || vehicleId === loadedFor) return;
		loadedFor = vehicleId;
		untrack(() => void load());
	});

	let roleColumns = $derived(
		SHARE_LEVELS.flatMap(
			key => capabilities?.roles.find(r => r.key === key && r.scope === 'vehicle') ?? []
		)
	);
	let roleGroups = $derived(
		groupByArea((capabilities?.permissions ?? []).filter(p => p.scope === 'vehicle' && p.grantable))
	);
	let owner = $derived(people.find(p => p.owner));
	const nameOf = (person: Person) => person.displayName?.trim() || 'Someone';

	let tableOpen = $state(false);
	snapshot({ capture: () => tableOpen, restore: open => (tableOpen = open) });
	let leaveOpen = $state(false);
	async function leave() {
		if (!sharedAccess?.shareId) return;
		try {
			await shareApi.decline(sharedAccess.shareId);
		} catch (error) {
			appStore.showError(`Couldn't leave “${vehicleName}”. ${userFacingErrorMessage(error)}`);
			throw error;
		}
		toast.success(`You left “${vehicleName}”`);
		onLeft();
	}
</script>

<Card.Root>
	<Card.Header class="flex flex-row flex-wrap items-center justify-between gap-3">
		<div class="space-y-1">
			<Card.Title level={2}>People with access</Card.Title>
			<Card.Description>
				{manages
					? 'Everyone who can see this car, and invitations not yet answered.'
					: 'Everyone who can see this car.'}
			</Card.Description>
			{#if sharedAccess}
				<p class="text-sm text-foreground" data-testid="own-access">
					{OWN_ACCESS[sharedAccess.level]}
				</p>
			{/if}
		</div>
		{#if manages}
			<Button onclick={onShare}>
				<UserPlus class="h-4 w-4" aria-hidden="true" />
				Share
			</Button>
		{/if}
	</Card.Header>
	<Card.Content class="space-y-3">
		<TransferNotices
			bind:this={notices}
			bind:overview={transfers}
			{vehicleId}
			onAccepted={() => onOwnerChanged?.()}
		/>
		{#if loading && !loadError && people.length === 0}
			<Skeleton class="h-12 w-full" />
		{:else if loadError}
			<LoadErrorCard
				compact
				title="Couldn't load who has access"
				message={loadError}
				onRetry={load}
			/>
		{:else if manages}
			<ShareList
				bind:this={list}
				{vehicleId}
				{vehicleName}
				canShareFinancials={isOwner || seesFinancials}
				canAddCoOwner={isOwner}
				owner={owner ? { name: owner.displayName?.trim() || null, you: isOwner } : undefined}
				emptyHint="Share this car to give someone else access."
				handOver={handOver || undefined}
				onOffered={() => notices?.load()}
			/>
		{:else}
			<section aria-labelledby="people-members" class="space-y-2">
				<h3 id="people-members" class="text-sm font-medium">Members</h3>
				<ul class="divide-y rounded-md border">
					{#each [...people].sort((a, b) => Number(b.owner) - Number(a.owner)) as person, i (i)}
						<li class="flex items-center gap-3 px-3 py-2.5">
							<InitialsAvatar name={person.displayName} />
							<p class="min-w-0 flex-1 truncate text-sm font-medium">
								{nameOf(person)}{person.you ? ' (you)' : ''}
							</p>
							<span class="text-sm text-muted-foreground">
								{person.owner ? 'Owner' : person.roles.map(r => r.name).join(', ') || 'Member'}
							</span>
						</li>
					{/each}
				</ul>
			</section>
		{/if}
		{#if sharedAccess?.shareId}
			<Button variant="outline" onclick={() => (leaveOpen = true)}>
				<LogOut class="h-4 w-4" aria-hidden="true" />
				Leave this car
			</Button>
		{/if}
	</Card.Content>
</Card.Root>

{#if roleGroups.length > 0 && roleColumns.length > 0}
	<Card.Root>
		<Card.Content>
			<Collapsible.Root bind:open={tableOpen}>
				<Collapsible.Trigger
					class="flex min-h-10 w-full items-center justify-between gap-2 text-left font-medium"
				>
					What each role can do
					<ChevronDown
						class="h-4 w-4 transition-transform duration-200 {tableOpen ? 'rotate-180' : ''}"
						aria-hidden="true"
					/>
				</Collapsible.Trigger>
				<Collapsible.Content class="pt-3">
					<div class="overflow-x-auto">
						<table class="w-full max-w-prose table-fixed text-sm">
							<thead>
								<tr class="border-b text-left">
									<th scope="col" class="py-2 pr-2 font-medium">Can</th>
									{#each roleColumns as role (role.key)}
										<th scope="col" class="w-14 px-1 py-2 text-center font-medium sm:w-24">
											{role.name}
										</th>
									{/each}
								</tr>
							</thead>
							{#each roleGroups as group (group.area)}
								<tbody>
									<tr>
										<th
											scope="rowgroup"
											colspan={roleColumns.length + 1}
											class="pt-4 pb-1 text-left text-xs font-semibold tracking-wide text-muted-foreground uppercase"
										>
											{group.area}
										</th>
									</tr>
									{#each group.rows as row (row.id)}
										<tr class="border-b last:border-0">
											<th scope="row" class="py-2 pr-2 text-left font-normal">{row.label}</th>
											{#each roleColumns as role (role.key)}
												<td class="px-1 py-2 text-center">
													{#if role.permissions.includes(row.id)}
														<Check class="mx-auto h-4 w-4 text-primary" aria-hidden="true" />
														<span class="sr-only">Yes</span>
													{:else}
														<span class="sr-only">No</span>
													{/if}
												</td>
											{/each}
										</tr>
									{/each}
								</tbody>
							{/each}
						</table>
					</div>
				</Collapsible.Content>
			</Collapsible.Root>
		</Card.Content>
	</Card.Root>
{/if}

<ConfirmDialog
	bind:open={leaveOpen}
	title="Leave “{vehicleName}”?"
	description="It will leave your fleet, and you'll need a new invitation to see it again."
	confirmLabel="Leave"
	onConfirm={leave}
/>
