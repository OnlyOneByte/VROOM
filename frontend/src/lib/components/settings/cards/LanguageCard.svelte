<script lang="ts">
	import { Card, CardContent, CardHeader, CardTitle } from '#lib/components/ui/card/index.ts';
	import Segmented from '#lib/components/common/Segmented.svelte';
	import { settingsStore } from '#lib/stores/settings.svelte.ts';
	import { appStore } from '#lib/stores/app.svelte.ts';
	import { userFacingErrorMessage } from '#lib/utils/error-handling.ts';
	import { applyLanguage, LANGUAGE_NAMES } from '#lib/utils/language.ts';
	import { isLocale, locales, type Locale } from '#lib/paraglide/runtime.js';
	import { m } from '#lib/paraglide/messages.js';

	type Choice = Locale | 'auto';

	const options: { value: Choice; label: string }[] = [
		{ value: 'auto', label: m.language_auto() },
		...locales.map(locale => ({ value: locale, label: LANGUAGE_NAMES[locale] }))
	];

	let saving = $state<Choice | null>(null);
	let saved = $derived.by<Choice>(() => {
		const language = settingsStore.settings?.language;
		return isLocale(language) ? language : 'auto';
	});
	let value = $derived(saving ?? saved);

	async function choose(next: Choice) {
		saving = next;
		const language = next === 'auto' ? null : next;
		try {
			await settingsStore.update({ language });
			const outcome = applyLanguage(language);
			if (outcome === 'reloading') return;
			saving = null;
			if (outcome === 'blocked') appStore.showError(m.language_cookie_blocked());
		} catch (error) {
			saving = null;
			appStore.showError(`${m.language_save_failed()}. ${userFacingErrorMessage(error)}`);
		}
	}
</script>

<Card variant="section">
	<CardHeader>
		<CardTitle level={2} class="text-base">{m.language_label()}</CardTitle>
	</CardHeader>
	<CardContent>
		<div class="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-1">
			<p id="language-description" class="min-w-0 text-sm text-muted-foreground">
				{m.language_description()}
			</p>
			<Segmented
				label={m.language_label()}
				describedby="language-description"
				{value}
				{options}
				readonly={saving !== null}
				onValueChange={choose}
			/>
		</div>
	</CardContent>
</Card>
