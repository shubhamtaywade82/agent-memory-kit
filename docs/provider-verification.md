# Provider verification

Agent Memory Kit uses two kinds of evidence for its optional providers. They are kept apart, because a mock proves only that the code talks to a server in the expected way.

| Evidence | What it shows | Where | Counts as model verification? |
| --- | --- | --- | --- |
| Mock provider tests | Request and response handling against a local stand-in HTTP server. Two tests in `test/core.test.ts`, labelled `mock provider:` | `npm test` | No |
| Live verification | Real models on a real local Ollama: compatibility, output validity, latency, fallback, redaction and semantic retrieval | `npm run test:live`, recorded in `docs/evidence/` | Yes, only for the versions recorded there |

## How to run the live checks

Requirements:

- Ollama reachable at `OLLAMA_BASE_URL`, default `http://127.0.0.1:11434`.
- The two models pulled: `ollama pull nomic-embed-text` and `ollama pull qwen2.5:1.5b`.

Then run:

```bash
npm run test:live
```

The script sets `AGENT_MEMORY_LIVE=1`. Without that variable every live check is skipped. With it, an unreachable endpoint or a model that is not pulled fails the run. A configured live run cannot pass silently. `npm test` never runs the live suite, so ordinary CI needs no model.

Overrides:

- `AGENT_MEMORY_LIVE_CHAT_MODEL`, default `qwen2.5:1.5b`.
- `AGENT_MEMORY_LIVE_EMBED_MODEL`, default `nomic-embed-text`.
- `AGENT_MEMORY_LIVE_REPORT`, default `test-results/live-provider-report.json`, which is gitignored.

The corpus is `test/fixtures/eval/summary-corpus.json`. Its SHA-256 is recorded in every report, so two reports can be compared only when their corpus hashes match.

## Latest recorded run

Report: [`docs/evidence/live-provider-report-2026-12-13.json`](evidence/live-provider-report-2026-12-13.json)

| Item | Value |
| --- | --- |
| Recorded at | 2026-12-13T21:11:59Z |
| Ollama | 0.40.22 |
| Chat model | `qwen2.5:1.5b`, digest `65ec06548149`, Q4_K_M, 1.5B parameters |
| Embedding model | `nomic-embed-text`, digest `0a109f422b47`, F16, 137M parameters |
| Host | Linux x64, 4 CPUs, no GPU, Node v22.23.5 |
| Corpus | version 1, 4 sessions, 9 events, SHA-256 `a8eea13bd10b…` |

Verification checks, all asserted and all passed:

| Check | Result |
| --- | --- |
| Compatibility | Ollama answers. Both models are pulled, and their digests are recorded. |
| Embedding shape | 768 dimensions for every vector. All values finite. Median 44 ms, maximum 83 ms. |
| Semantic ordering | Related pair cosine distance 0.162. Unrelated texts 0.649 and 0.618. |
| Chat fallback | A missing chat model returns HTTP 404. The service stores a rule-based `change` observation and a fallback summary, and the call does not fail. |
| Embedding fallback | A missing embedding model is recorded as a failure with Ollama's message. Keyword search still answers. |
| End to end | The secret in the webhook session is not stored. Health is `ok`: 5 vectors stored, 0 failed. |
| Semantic retrieval | The query `money amounts off by a cent` shares no word with the stored text. The top hit, "Update Invoice Calculation to Remove Tax Rounding", came from the vector index only. |

Quality checks, recorded and not gated:

| Check | Result |
| --- | --- |
| Event compression | 9 of 9 events produced a valid draft. The type matched the expectation for 5 of 9. Median 6.1 s per event on CPU. |
| Session summaries | All 4 summaries came back with every list empty. Mean evidence coverage 0. Median 6.3 s per summary. |

## Findings

1. **The chat model returned empty summaries, and the service accepted them.** Every corpus session produced a summary that parses and has all four lists empty. No fallback path catches this, because the output is valid JSON with the right shape. A probe made before the run reproduced the same result. The service now treats such a summary as failed and falls back to the deterministic summary (commit `7e90484`). The report above measures the model's own output, before that change. A real-model check after the change stored the deterministic summary for the tax session: the model's empty lists were replaced by the observation facts and test titles.
2. **Type classification is imperfect.** The 1.5B model agreed with the expected type for 5 of 9 events.
3. **CPU latency is high for chat and low for embeddings.** A compression call took about 6 seconds. An embedding took about 44 ms.
4. **Semantic retrieval worked for the tested query.** It is one query, so this is an existence check, not a retrieval-quality measurement.

## Limits

- One machine, CPU only, with Ollama 0.40.22. Newer Ollama versions have not been tested.
- Two small models: a 1.5B chat model and a 137M embedding model. The factory default chat model, `qwen3.5:9b`, has not been verified.
- Only Ollama has been tested. Other OpenAI-compatible endpoints have not.
- The corpus is small: 4 sessions and 9 events. The mention terms were written by hand. The quality numbers describe this corpus, not a general quality level.
- Chat runs use temperature 0.1, so runs are not bit-identical. Compare runs by their verification results and their recorded digests, not by exact text.

## Repeating the run

Run `npm run test:live` on the same environment, then compare the new report with the evidence file: the model digests, the corpus SHA-256 and the verification results should match. A change in any verification check is a regression. Quality numbers may move between runs.
