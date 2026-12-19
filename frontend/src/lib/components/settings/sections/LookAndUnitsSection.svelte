<script lang="ts">
	import { onMount } from 'svelte';
	import { trackPendingSave } from '#lib/utils/pending-saves.ts';
	import { settingsStore } from '#lib/stores/settings.svelte.ts';
	import { appStore } from '#lib/stores/app.svelte.ts';
	import { authStore } from '#lib/stores/auth.svelte.ts';
	import { userFacingErrorMessage } from '#lib/utils/error-handling.ts';
	import { fetchLastSyncTime } from '#lib/utils/sync/sync-loader.ts';
	import ThemeCard from '#lib/components/settings/cards/ThemeCard.svelte';
	import LanguageCard from '#lib/components/settings/cards/LanguageCard.svelte';
	import ThemePickerCard from '#lib/components/settings/cards/ThemePickerCard.svelte';
	import UnitPreferencesCard from '#lib/components/settings/cards/UnitPreferencesCard.svelte';
	import ConfirmDialog from '#lib/components/common/ConfirmDialog.svelte';
	import SettingsLoaded from '#lib/components/settings/SettingsLoaded.svelte';
	import { createSettingsSaver } from '#lib/components/settings/settings-saver.svelte.ts';
	import type { UnitPreferences, UserSettings } from '#lib/types/index.ts';
	import type { UnitSwitchOffer } from '#lib/utils/vehicle-unit-switch.ts';

	let settings = $derived(settingsStore.settings);

	let distanceUnit = $state<'miles' | 'kilometers'>('miles');
	let volumeUnit = $state<'gallons_us' | 'gallons_uk' | 'liters'>('gallons_us');
	let chargeUnit = $state<'kwh'>('kwh');
	let currencyUnit = $state('USD');
	let businessMileageRate = $state(0);
	let isInitialized = $state(false);
	let lastUnits: UnitPreferences | null = null;

	const saver = createSettingsSaver(() => (isInitialized = false));

	onMount(() => trackPendingSave(() => saver.busy));

	$effect(() => {
		if (settings && !isInitialized) {
			distanceUnit = settings.unitPreferences.distanceUnit;
			volumeUnit = settings.unitPreferences.volumeUnit;
			chargeUnit = settings.unitPreferences.chargeUnit;
			currencyUnit = settings.currencyUnit;
			businessMileageRate = settings.businessMileageRate ?? 0;
			lastUnits = { ...settings.unitPreferences };
			isInitialized = true;
		}
	});

	async function saveSettings(updates: Partial<UserSettings>, savedMessage: string) {
		try {
			await saver.persist(updates);
			await fetchLastSyncTime();
			appStore.showSuccess(savedMessage);
			return true;
		} catch (error) {
			appStore.showError(`Couldn't save settings. ${userFacingErrorMessage(error)}`);
			return false;
		}
	}

	const unitSwitcher = () => import('#lib/utils/vehicle-unit-switch.ts');
	let unitSwitch = $state<UnitSwitchOffer | null>(null);
	let unitSwitchOpen = $state(false);
	let queuedSwitches = $state<UnitSwitchOffer[]>([]);

	function stillChosen(offer: UnitSwitchOffer): boolean {
		const chosen = offer.change.key === 'distanceUnit' ? distanceUnit : volumeUnit;
		return chosen === offer.change.value;
	}

	async function offerVehicleSwitch(before: UnitPreferences, after: UnitPreferences) {
		if (authStore.user?.demo) return;
		const switcher = await unitSwitcher();
		const change = switcher.changedUnit(before, after);
		if (!change) return;
		const offer = await switcher.unitSwitchOffer(change);
		if (!offer) return;
		queuedSwitches = [...queuedSwitches.filter(q => q.change.key !== offer.change.key), offer];
	}

	$effect(() => {
		if (unitSwitchOpen || queuedSwitches.length === 0) return;
		const [next, ...rest] = queuedSwitches;
		queuedSwitches = rest;
		if (next && stillChosen(next)) {
			unitSwitch = next;
			unitSwitchOpen = true;
		}
	});

	async function switchAll() {
		if (!unitSwitch) return;
		const { success, error } = await (await unitSwitcher()).switchAndReport(unitSwitch);
		if (error) appStore.showError(error);
		if (success) appStore.showSuccess(success);
	}

	function saveUnits() {
		const before = lastUnits ?? settings?.unitPreferences;
		const after = { distanceUnit, volumeUnit, chargeUnit };
		lastUnits = after;
		void saveSettings({ unitPreferences: after }, 'Units saved').then(saved => {
			if (saved && before) void offerVehicleSwitch(before, after);
		});
	}
</script>

<SettingsLoaded>
	<div class="space-y-6">
		<div id="appearance" tabindex="-1" class="scroll-mt-24 outline-none">
			<ThemeCard />
		</div>
		<div id="accent" tabindex="-1" class="scroll-mt-24 outline-none">
			<ThemePickerCard />
		</div>
		<div id="language" tabindex="-1" class="scroll-mt-24 outline-none">
			<LanguageCard />
		</div>
		<div id="units" tabindex="-1" class="scroll-mt-24 outline-none">
			<UnitPreferencesCard
				bind:distanceUnit
				bind:volumeUnit
				bind:chargeUnit
				bind:currencyUnit
				bind:businessMileageRate
				onUnitsChange={saveUnits}
				onCurrencyChange={() => void saveSettings({ currencyUnit }, 'Currency saved')}
				onRateChange={() => void saveSettings({ businessMileageRate }, 'Mileage rate saved')}
			/>
		</div>
	</div>
</SettingsLoaded>

<ConfirmDialog
	bind:open={unitSwitchOpen}
	title={unitSwitch?.title ?? ''}
	description={unitSwitch?.description ?? ''}
	confirmLabel="Switch all"
	cancelLabel="Only new vehicles"
	destructive={false}
	onConfirm={switchAll}
/>
