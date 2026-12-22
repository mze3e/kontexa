# Kontexa

Kontexa is an open-source governed agent runtime built on Kognita. The JavaScript 0.1.0 core provides a bounded agent loop, sessions, Kognita gateway and tool decision clients, suspend and resume, EVOLVE labels, and an AG-UI event stream. The Python package remains an early scaffold.

Every model call goes through `kognita serve`, and each registered tool call requires a Kognita decision and evidence. Denial, escalation, missing evidence, errors, and unknown outcomes fail closed. Human approval suspends execution; resume requires an explicit approval verified by Kognita for the exact action. Kontexa does not evaluate policy, hold provider keys, or maintain a separate audit log. Kognita's evidence chain is the audit record. Channel adapters can consume the event stream and invoke the runtime without commercial dependencies.

```sh
npm test
node bin/kontexa.js info
node bin/kontexa.js doctor --gateway http://localhost:8000
```

Doctor also accepts `KOGNITA_GATEWAY_URL` and fails if the gateway is unreachable. Configure a `KognitaGatewayClient`, a `GovernedToolDispatcher`, and a `GovernedRuntime` with an agent manifest to run a turn. The gateway returns `governance` containing `decisionId`, `evidenceId`, and nonempty string `citations`. The decision endpoint returns those references and an `outcome`. For resumed actions it must also return an `approval` with `approved: true`, a named `approver`, and the matching decision, evidence, run, agent, tool and arguments hash. These contracts should be adapted to the deployed Kognita service before integration.

See [the plan](docs/PLAN.md) for the architecture and roadmap. MIT licensed; see [LICENSE](LICENSE).
