<script lang="ts">
	import {
		Card,
		CardContent,
		CardDescription,
		CardHeader,
		CardTitle
	} from '#lib/components/ui/card/index.ts';
	import RoleLibrary from './RoleLibrary.svelte';
	import type { PermissionDescriptor } from '#lib/services/permission-api.ts';
	import { can, type PackedRules } from '#lib/utils/permissions.ts';

	interface Props {
		rules: PackedRules;
	}

	let { rules }: Props = $props();

	const AREAS = ['Administration', 'Their own account'] as const;
	const areaOf = (d: PermissionDescriptor) => (d.scope === 'server' ? AREAS[0] : AREAS[1]);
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
		<RoleLibrary
			scope="server"
			areas={AREAS}
			{areaOf}
			offers={d => d.scope !== 'vehicle'}
			holds={p => can(rules, p)}
		/>
	</CardContent>
</Card>
