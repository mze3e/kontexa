# Kontexa

**Open-source governed agent runtime built on Kognita.**

Kontexa is part of the [Kognita](https://github.com/mze3e/kognita) ecosystem. It runs agents under governance by architecture, not by instructions in a prompt: every action an agent takes is checked by Kognita before it happens, and the decision is recorded in Kognita's evidence chain.

> **Status: 0.0.1 early alpha.** This release is a placeholder scaffold that reserves the `kontexa` name on npm and PyPI. It exposes a version and a short description only. APIs will change without notice.

## Design

- **Every model call goes through `kognita serve`.** Model traffic passes Kognita's AI gateway, which authorises the request before it reaches a provider and records the outcome.
- **Every tool and MCP call goes through Kognita's MCP proxy and `decide()`.** Tool use is checked against policy before it runs, and every decision cites the rule it applied.
- **Fail closed.** If a check cannot be made, or the evidence cannot be recorded, the action does not proceed. Outcomes are ordered DENY > ESCALATE > HUMAN_APPROVAL > ALLOW.
- **Governance by architecture.** Guardrails live in the path the agent must take, not in instructions the model is asked to follow.

## Packages

This repository holds two packages:

- JavaScript: `npm install kontexa` (source in `src/`, CLI in `bin/`)
- Python: `pip install kontexa` (source in `python/`)

```bash
npm install kontexa
npx kontexa info
```

```bash
pip install kontexa
kontexa info
```

## License

MIT. See [LICENSE](LICENSE).
