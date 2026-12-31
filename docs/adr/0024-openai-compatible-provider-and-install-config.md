# ADR-0024: OpenAI-compatible provider and install configuration

- **Status:** Accepted
- **Date:** 2026-12-30
- **Deciders:** project maintainers

## Context

[ADR-0010](0010-provider-agnostic-llm-adapters-and-deterministic-testing.md) puts every model behind the provider port and requires deterministic tests on the mock. To run a company for real, Directorate needs at least one real provider (ROADMAP open question 1) and somewhere to configure it. Users want both hosted models and local ones (Ollama, LM Studio, llama.cpp, vLLM), and API keys must never end up in a company repo or the ledger.

## Decision

- The first real adapter speaks the **OpenAI-compatible chat completions API** (`POST <base_url>/chat/completions` with messages, tools and tool calls). One adapter covers OpenAI itself and most local and self-hosted servers. Vendor-specific adapters can follow.
- Providers are configured per install in **`<home>/config.yaml`**, not per company, because they describe the machine, not the company:

  ```yaml
  schema: 1
  providers:
    openai:
      kind: openai-compatible
      base_url: https://api.openai.com/v1
      api_key_env: OPENAI_API_KEY
    ollama:
      kind: openai-compatible
      base_url: http://127.0.0.1:11434/v1
  ```

- A company refers to a model as `<provider>/<model>` (for example `ollama/llama3.1`), where `<provider>` is a key under `providers`. The `mock` provider is always present.
- **API keys are read from environment variables** named by `api_key_env`; the config file holds only the variable's name. OS keychain storage comes with key management in Phase 7.
- The daemon's `mock` provider ships a small **demo script** for the template's `mock/scripted` model, so a new company does something visible offline: an agent woken by a message replies briefly in the same conversation. It is a demo, not a simulation of real behavior.

## Consequences

- Any OpenAI-compatible server works without new code, including fully local setups.
- Differences between compatible servers (tool-call support, usage reporting, error shapes) are handled in one adapter, which must be tolerant: a server that omits usage gets estimated counts, and one without tool support simply returns text.
- Per-install provider config means the same company can use a local model on one office and a hosted model on another, once placement exists. A company names models, not endpoints.
- Environment-variable keys are simple and keep secrets out of files, but they must be set wherever the daemon is started.

## Related

- [ADR-0010](0010-provider-agnostic-llm-adapters-and-deterministic-testing.md), [ADR-0023](0023-native-agent-loop-org-records-and-messaging.md)
- [ARCHITECTURE: The company repo and state](../ARCHITECTURE.md#5-the-company-repo-and-state)
