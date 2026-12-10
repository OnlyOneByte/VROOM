<script lang="ts">
	import LegalPage from '#lib/components/common/LegalPage.svelte';
</script>

<svelte:head>
	<title>Privacy Policy - VROOM Car Tracker</title>
	<meta name="description" content="VROOM privacy policy — how we handle your data." />
</svelte:head>

<LegalPage title="Privacy Policy" updated="December 2026">
	<section class="space-y-3 border-t pt-5">
		<h2 class="text-base font-semibold">Overview</h2>
		<p>
			VROOM ("the Service") is an open-source, self-hostable vehicle expense tracking application.
			This privacy policy describes how data is collected, used, and stored when you use the
			Service.
		</p>
		<p>
			Because VROOM is designed to be self-hosted, the operator of each instance controls where data
			is stored and how it is managed. This policy covers the default behavior of the software.
		</p>
	</section>

	<section class="space-y-3 border-t pt-5">
		<h2 class="text-base font-semibold">Data we collect</h2>
		<p>
			You sign in with Google, GitHub, or another sign-in provider the instance operator has set up.
			When you sign in, we receive and store:
		</p>
		<ul class="list-disc space-y-1 pl-6 marker:text-muted-foreground">
			<li>Your email address (it must be verified by the sign-in provider)</li>
			<li>Your display name</li>
			<li>Your account ID at the sign-in provider (for authentication)</li>
			<li>
				A link to your profile picture, if the provider has one (the image itself is not stored)
			</li>
		</ul>
		<p>When you use the Service, you may provide:</p>
		<ul class="list-disc space-y-1 pl-6 marker:text-muted-foreground">
			<li>Vehicle information (make, model, year, VIN, license plate)</li>
			<li>Expense records (fuel, maintenance, insurance, financing)</li>
			<li>Insurance and loan details, such as policy numbers, agent contacts, and lender terms</li>
			<li>Odometer readings, trips, and reminders</li>
			<li>Driver names, notes, and any places you type into a trip or expense</li>
			<li>Photos of vehicles, receipts, or documents</li>
		</ul>
		<p>
			The Service uses your device's location only if you turn it on in Settings. It is then saved
			with the entry you are adding.
		</p>
	</section>

	<section class="space-y-3 border-t pt-5">
		<h2 class="text-base font-semibold">How data is stored</h2>
		<p>
			All data is stored in the instance's database: either a SQLite file on the server where the
			instance is hosted, or a Postgres database that the instance operator runs or chooses. Either
			way, the data stays under the operator's control. No data is sent to third-party analytics
			services, advertising networks, or data brokers.
		</p>
		<p>
			Passwords and keys you give the Service for your own storage or AI providers are encrypted
			before they are saved.
		</p>
		<p>
			Photos are stored only in a storage provider you connect: Google Drive, Google Photos, an
			S3-compatible service (such as Amazon S3, Backblaze B2, or Cloudflare R2), or WebDAV (such as
			Nextcloud). The Service does not store photo files on the server. If you have not connected a
			storage provider, you cannot upload photos.
		</p>
		<p>
			If you turn on backups, a copy of your data is also saved to the storage provider you choose
			(Google Drive, S3-compatible, or WebDAV) as a ZIP of CSV files. With Google Drive you can also
			mirror your data to a Google Sheets spreadsheet. This data remains under that provider
			account's control and access policies.
		</p>
		<p>
			The server keeps logs of requests (such as the page asked for and whether it worked) and of
			errors. Sign-in codes, tokens, and secret links are removed from these logs. To limit abuse,
			the server briefly counts requests per IP address in memory. Full IP addresses are not saved;
			your sessions and account events keep a shortened IP range and the device name your browser
			reports, shown in your list of sessions.
		</p>
	</section>

	<section class="space-y-3 border-t pt-5">
		<h2 class="text-base font-semibold">Google API usage</h2>
		<p>
			If you sign in with Google or connect Google storage, the Service uses these Google scopes:
		</p>
		<ul class="list-disc space-y-1 pl-6 marker:text-muted-foreground">
			<li>Basic profile and email — to sign you in</li>
			<li>
				Drive file access — to create and manage backup files, photos, and the optional Google
				Sheets mirror in your Drive
			</li>
			<li>
				Photos append-only — to upload photos to your Google Photos (Google Photos storage only)
			</li>
			<li>Photos read for app-created items — to show photos the Service uploaded</li>
		</ul>
		<p>
			The Service only accesses files and photos it creates. It does not read, modify, or delete any
			other files in your Google Drive or any other photos in your Google Photos library.
		</p>
	</section>

	<section class="space-y-3 border-t pt-5">
		<h2 class="text-base font-semibold">AI helpers (optional)</h2>
		<p>
			AI helpers are off until you add an AI provider in Settings. You choose the provider and give
			your own key or server address. Supported providers include OpenAI-compatible services (such
			as OpenAI and OpenRouter), Anthropic, Google Gemini, and self-hosted Ollama, LM Studio, or
			vLLM.
		</p>
		<ul class="list-disc space-y-1 pl-6 marker:text-muted-foreground">
			<li>
				Receipt reading: the receipt image is sent to the provider you chose so it can read the
				amounts.
			</li>
			<li>
				Assistant: your question, recent messages in the chat, your time zone, and the vehicle,
				expense, fuel, financing, insurance, and reminder summaries it needs to answer are sent to
				the provider you chose.
			</li>
		</ul>
		<p>
			If you have not chosen a receipt provider, the built-in text reader reads receipts on the
			server and the image never leaves it. What a provider does with the data it receives is
			governed by that provider's own terms and privacy policy.
		</p>
	</section>

	<section class="space-y-3 border-t pt-5">
		<h2 class="text-base font-semibold">Sharing</h2>
		<p>
			You can share a vehicle with another person who has an account on the same instance, as a
			viewer or an editor. They can then see, and editors can add to, that vehicle's records.
			Viewers do not see financing, insurance, or other drivers' stats. You can stop sharing at any
			time, and the other person can leave a share. There are no public links to vehicles.
		</p>
	</section>

	<section class="space-y-3 border-t pt-5">
		<h2 class="text-base font-semibold">Notifications & calendar feed (optional)</h2>
		<p>
			If the instance supports push notifications and you turn them on, the Service saves your
			browser's push address and browser name. Reminder alerts (the reminder's name and when it is
			due) are delivered through your browser maker's push service, such as Google, Mozilla, Apple,
			or Microsoft.
		</p>
		<p>
			If you create a calendar feed, anyone with its secret link can see the events in it, such as
			reminders, insurance renewals, and loan payments. Vehicle names and amounts are left out
			unless you turn them on. You can replace the link or turn the feed off at any time.
		</p>
	</section>

	<section class="space-y-3 border-t pt-5">
		<h2 class="text-base font-semibold">Cookies & sessions</h2>
		<p>
			The Service uses a session cookie to keep you signed in. This cookie contains only a session
			identifier and is required for the Service to function. Sessions expire after 30 days. A
			short-lived cookie is also used for about 10 minutes while you sign in. No tracking cookies,
			analytics cookies, or third-party cookies are used.
		</p>
		<p>
			Your browser also keeps some data on your device, such as your theme, your account details for
			faster loading, and entries you make while offline until they can be sent.
		</p>
		<p>
			So you can use the app offline, your browser also saves a copy of your data and the app's
			pages on this device (in IndexedDB and the browser cache). Signing out always removes this
			copy. If some entries have not been sent yet, you are usually asked whether to keep them on
			the device or remove them too. You can also remove it at any time with "Remove this device's
			data" in Settings.
		</p>
	</section>

	<section class="space-y-3 border-t pt-5">
		<h2 class="text-base font-semibold">Data retention & deletion</h2>
		<p>
			Your data is retained as long as your account exists. You can export all your data at any time
			via the backup feature (a ZIP of CSV files). Photos are not included in the export; they stay
			in your storage provider. Deleting your account is not yet available in the app. To delete
			your account and all associated data, contact the instance operator.
		</p>
		<p>
			Data saved to your own storage provider (Google Drive, Google Photos, S3-compatible, or
			WebDAV) remains there even if your account on this instance is deleted. You can manage or
			delete that data directly with that provider.
		</p>
	</section>

	<section class="space-y-3 border-t pt-5">
		<h2 class="text-base font-semibold">Community comparisons (optional)</h2>
		<p>
			If this server has community comparisons turned on (they are on unless the operator turns them
			off) and you switch on "Include my vehicles in community stats" in Settings, anonymous
			averages built from your vehicles are shown to other people on the same server who have also
			opted in. Each average covers a group of about 30 people or more (a server can set this, but
			never below 20). The average, the group size and whether a group is shown at all have random
			noise added. That strictly limits how much anyone can learn about you from them, including
			whether you are in a group, and an average is never your own numbers. Only make, model and
			model year, powertrain, vehicle kind (such as car or motorcycle), vehicle age, your currency,
			your region if you set one, and from the last 12 months your fuel, maintenance and insurance
			costs, your fuel or charge amounts, and the distance driven (worked out from your odometer
			readings) are used. The dates of your first expense and first odometer reading are used to
			check that you had the vehicle for the whole period. Your VIN, license plate, nickname, notes,
			and places are never used.
		</p>
		<p>
			Nothing leaves the server unless the operator turns on a community stats collector, which
			receives only the combined averages and a rough count of people who opted in. The setting is
			off by default, and restoring a backup never turns it on. New averages are published about
			every 30 days, so after you opt in it can take up to that long before you see any. If you turn
			it off, you are left out from the next daily refresh.
		</p>
	</section>

	<section class="space-y-3 border-t pt-5">
		<h2 class="text-base font-semibold">Third-party services</h2>
		<p>
			The Service only talks to the third-party services below, and only the ones the operator or
			you set up:
		</p>
		<ul class="list-disc space-y-1 pl-6 marker:text-muted-foreground">
			<li>Google, GitHub, or the operator's sign-in provider — for authentication</li>
			<li>
				Google Drive, Google Sheets, and Google Photos — for backup, data mirroring, and photo
				storage (optional)
			</li>
			<li>S3-compatible or WebDAV storage you choose — for backup and photo storage (optional)</li>
			<li>The AI provider you choose — for receipt reading and the assistant (optional)</li>
			<li>Your browser maker's push service — for notifications (optional)</li>
			<li>
				The place-name lookup you choose, such as OpenStreetMap — it receives a location to name
				(optional)
			</li>
			<li>
				A community stats collector the operator turns on — it receives only combined averages
				(optional)
			</li>
		</ul>
		<p>
			No other third-party services are used. There is no analytics, advertising, or tracking
			integration of any kind.
		</p>
	</section>

	<section class="space-y-3 border-t pt-5">
		<h2 class="text-base font-semibold">Open source</h2>
		<p>
			VROOM is open-source software. You can review the complete source code to verify exactly what
			data is collected and how it is handled. The source code is available on
			<a
				href="https://github.com/OnlyOneByte/vroom"
				class="font-medium text-accent-ink underline underline-offset-4 hover:decoration-2"
				target="_blank"
				rel="noopener noreferrer"
			>
				GitHub
			</a>.
		</p>
	</section>

	<section class="space-y-3 border-t pt-5">
		<h2 class="text-base font-semibold">Changes to this policy</h2>
		<p>
			This policy may be updated from time to time. Changes will be reflected on this page with an
			updated date. Continued use of the Service after changes constitutes acceptance of the updated
			policy.
		</p>
	</section>

	<section class="space-y-3 border-t pt-5">
		<h2 class="text-base font-semibold">Contact</h2>
		<p>
			If you have questions about this privacy policy or how your data is handled, please open an
			issue on the
			<a
				href="https://github.com/OnlyOneByte/vroom"
				class="font-medium text-accent-ink underline underline-offset-4 hover:decoration-2"
				target="_blank"
				rel="noopener noreferrer"
			>
				GitHub repository
			</a>
			or contact the instance operator.
		</p>
	</section>
</LegalPage>
