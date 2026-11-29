# Adding an AI provider

AI providers power two things: the assistant (`ai.llm`) and receipt scanning (`ai.vision`).
Each capability has its own registry, and both build their entries with `modelDescriptor()`
in `backend/src/api/providers/domains/model/model-registry.ts`. The descriptor gives you
the rest for free:
- the connect form;
- encrypting and redacting the API key;
- checking the base URL against the outbound rules;
- the provider catalog.

## A new OpenAI-compatible service: two production files

Most hosted and self-hosted model servers speak the OpenAI chat API. Adding one takes **one
entry in each registry**, and no new adapter or frontend change:

| File | What goes in it |
|---|---|
| `backend/src/api/providers/domains/llm/registry.ts` | One `modelDescriptor('ai.llm', …)` entry in `LLM_PROVIDERS` |
| `backend/src/api/providers/domains/vlm/registry.ts` | One `modelDescriptor('ai.vision', …)` entry in `VISION_PROVIDERS` |
| *Tests* | One line in `WIRE` in `provider-contracts.test.ts` |

LM Studio, vLLM and OpenRouter were added this way. The LM Studio assistant entry:

```ts
'lm-studio': modelDescriptor('ai.llm', ADAPTERS, {
  label: 'LM Studio (self-hosted)',
  vendor: 'LM Studio',
  description: 'A model you run yourself with LM Studio',
  transport: 'openai-compatible',
  model: 'qwen2.5-7b-instruct',
  baseUrl: 'http://localhost:1234/v1',
  apiKey: 'optional',
}),
```

- **`transport`** picks the adapter: `openai-compatible`, `anthropic` or `gemini`.
- **`model`** and **`baseUrl`** are the form's defaults. The user can change both. A
  `baseUrl` adds a required Base URL field to the form.
- **`apiKey`** says whether the service needs a key:
  - `true` for a hosted service (OpenRouter, Anthropic, Gemini). The provider can't be saved
    without one.
  - `'optional'` for a server that may or may not have one (OpenAI-compatible, LM Studio,
    vLLM). Without a key, no `Authorization` header is sent.
  - `false` for a server that never takes one (Ollama). The form shows no key field.

A service that only offers one capability gets an entry in just that registry.

## What the descriptor does for the key and the base URL

- **The key is a secret.** It is stored encrypted, never returned to the browser, and never
  put in an error message, a logged URL or logged headers.
- **Changing the base URL asks for the key again** when one is saved, or when the saved
  credentials can't be read, so a saved key is never sent to a new server. An update that
  sends credentials without the key clears the saved one.
- **The base URL goes through the outbound guard.** It is checked when the provider is saved
  and again when it is used, with the owner's private-network policy (see
  `PRIVATE_PROVIDER_ENDPOINTS` and `ADMIN_EMAILS` in [deployment.md](../deployment.md)).
  Requests go out through `fetchOutbound`, which pins DNS and doesn't follow redirects.
- **Every request has a timeout.** The OpenAI-compatible adapters use 60 s for the assistant
  and 30 s for a receipt.

## A new wire format

A service that doesn't speak an existing format needs an adapter for each capability: an
`LlmProvider` class next to `llm/openai-compatible.ts`, a `VlmProvider` class next to
`vlm/openai-compatible.ts`, and a new `ModelTransport` value in each `ADAPTERS` map. Send
requests through `postModelJson()` in `model/model-transport.ts`, which applies the outbound
guard and the timeout, and never logs the URL, headers or request body.

## Tests

The subject tables in `provider-contracts.test.ts` are typed against the registry ids, so a
new entry fails type-checking until it has a `WIRE` line. The model contract
(`test-helpers/provider-contracts/model.ts`) then runs on it against a local server bound to
`127.0.0.1`:
- it sends the request shape the vendor expects;
- it sends the key where the vendor reads it;
- without a key, it either refuses to be created (a required key) or sends no credential;
- a non-2xx answer is an error that never names the key;
- the request carries a timeout and fails when it fires;
- the base URL goes through the pinned outbound resolver.

The descriptor contract checks the schema and the catalog entry.
