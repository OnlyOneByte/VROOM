<script lang="ts">
	let { domain }: { domain: string } = $props();
</script>

<section>
	<h2>Place finder stub</h2>
	<p data-testid="place-finder-stub">{domain}</p>
</section>
