<script lang="ts">
	import * as Table from '#lib/components/ui/table/index.ts';
	import { formatCurrency, toDateInputValue } from '#lib/utils/formatters.ts';
	import { coverageRows } from '#lib/utils/insurance-coverage.ts';
	import type { InsuranceTerm } from '#lib/types/index.ts';

	interface Props {
		term: InsuranceTerm;
		vehicleName: (_id: string) => string;
		level?: 2 | 3;
	}

	let { term, vehicleName, level = 2 }: Props = $props();

	const today = toDateInputValue(new Date());
	let headingId = $derived(`coverage-${term.id}`);
	let cars = $derived(
		(term.vehicles ?? [])
			.filter(car => car.removedOn === null || toDateInputValue(car.removedOn) > today)
			.map(car => ({
				id: car.vehicleId,
				share:
					term.premiumShares?.find(s => s.vehicleId === car.vehicleId)?.amount ?? car.premiumAmount
			}))
	);
	let rows = $derived(
		coverageRows(
			term.coverages ?? [],
			cars.map(car => car.id)
		)
	);
	let showShared = $derived(rows.some(row => row.shared !== null));
</script>

{#if rows.length > 0}
	<section aria-labelledby={headingId} class="space-y-2">
		<svelte:element
			this={`h${level}`}
			id={headingId}
			class="text-base font-semibold text-foreground"
		>
			Coverage
		</svelte:element>
		<Table.Root aria-labelledby={headingId}>
			<Table.Header>
				<Table.Row>
					<Table.Head scope="col" class="text-muted-foreground">Coverage</Table.Head>
					{#if showShared}
						<Table.Head scope="col" class="text-muted-foreground">All cars</Table.Head>
					{/if}
					{#each cars as car (car.id)}
						<Table.Head scope="col" class="text-muted-foreground">
							<span class="block text-foreground">{vehicleName(car.id)}</span>
							{#if car.share !== null}
								<span class="block font-normal tabular-nums">{formatCurrency(car.share)}</span>
							{/if}
						</Table.Head>
					{/each}
				</Table.Row>
			</Table.Header>
			<Table.Body>
				{#each rows as row (row.key)}
					<Table.Row>
						<Table.Head scope="row" class="font-normal whitespace-normal text-foreground">
							{row.label}
						</Table.Head>
						{#if showShared}
							<Table.Cell class="tabular-nums">{row.shared ?? 'Per car'}</Table.Cell>
						{/if}
						{#each cars as car (car.id)}
							<Table.Cell class="tabular-nums">
								{row.byCar.get(car.id) ?? (row.shared === null ? 'Not covered' : 'Same')}
							</Table.Cell>
						{/each}
					</Table.Row>
				{/each}
			</Table.Body>
		</Table.Root>
	</section>
{/if}
