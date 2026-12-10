# Adding a geocoding provider

A geocoder (the `geo` provider kind, shown to users as a "place finder") turns a pinned point into
place names. VROOM ships two: Nominatim and Photon, both backed by OpenStreetMap. Users add one in
Settings › Location and can point it at their own server.

## What a place finder gets

`POST /api/v1/location/reverse` is the only caller. Before it calls a provider it:

- does nothing while the user's location tags are off, and for the demo account;
- rounds the point to 4 decimals (about 11 m), or coarser at the user's precision;
- passes the user's language tag and a limit of 5.

A provider must never log the URL, the coordinates, a key or the response body. Errors carry the
HTTP status or "timed out" only. The shared `getGeoJson` helper in
`backend/src/api/providers/domains/geo/geo-transport.ts` already does this, sends a VROOM
User-Agent, applies the timeout and the per-server rate limit, and goes through the outbound
resolver that enforces the private-network policy.

## A new provider: two production files

1. **The adapter**, `backend/src/api/providers/domains/geo/<name>.ts`: a class implementing
   `GeoProvider` (`reverse({ latE6, lngE6, lang, limit })`, returning `GeoCandidate[]`). Build the
   URL from `settings.baseUrl`, call `getGeoJson`, and map each result to
   `{ label, kind, address, distanceM }`. Use `osmKind` for OpenStreetMap tags and
   `distanceMetres` for the distance from the query point. Drop results with no usable name.
   Return several candidates when the service can: Nominatim's `/reverse` gives only the one
   nearest object, so the fuel-first ordering only has an effect with providers like Photon.
2. **The registry entry** in `backend/src/api/providers/domains/geo/registry.ts`: one
   `geoDescriptor({...})` call with the label, description, default base URL, a short help line
   for the URL field, `features.attribution` (shown under the suggestions, required by most data
   licences) and `features.minIntervalMs` (the server's rate limit; 0 for none).

The catalog, the Settings › Location card, the create and edit form, the base-URL safety checks,
"Test connection" and the default-provider choice all come from the descriptor. No frontend change
is needed.

A keyed service (Google Places, Mapbox, HERE, OpenCage) sets `apiKey: true` on its
`geoDescriptor({...})` call, or `apiKey: 'optional'` when the key is optional. The form then asks
for an API key and asks again when the base URL changes. The key is stored encrypted and never
returned. `getGeoProvider` reads it and passes it to the adapter as `settings.apiKey`. In the
adapter, put the key only where the vendor reads it, never log the URL, and set the contract
subject's `credential` to match (`{ query: '<param>' }` or `{ header, value }`). The kit's keyed
branches already run against a test-only vendor in `test-helpers/fake-keyed-geocoder.ts`.

## Tests

Add the provider to `GEO_SUBJECTS` in
`backend/src/api/providers/__tests__/provider-contracts.test.ts` with a sample `okResponse`, the
request path, the coordinate parameter names and its `credential` (`null` when it takes no key).
The coverage test fails until you do. `describeGeoContract` then checks:

- the request shape: a GET with the point, the User-Agent and the language;
- that a key goes only where the vendor reads it, and that no key means no credential;
- that a non-2xx answer is an error naming no coordinates or key, in the logs too;
- the timeout;
- that the base URL goes through the pinned outbound resolver;
- that two back-to-back lookups keep to `minIntervalMs`;
- that there is an attribution to show.

The descriptor contract runs for every registry entry automatically.
