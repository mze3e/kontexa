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

Durable checkpoints contain conversation history and tool arguments while an approval is open. Store checkpoint files on an encrypted volume with access restricted to the runtime. Closed checkpoints purge the stored resume payload and tool arguments.

Approval inboxes expose `GET /approvals`, `GET /approvals/:checkpointId`, `GET /approvals/ui`, and `POST /approvals/:checkpointId/decision`. Configure `authenticate` to return a named human identity and an optional human credential, `origin` to the public origin, and a server-side `resume` callback or runtime. Decision requests require JSON, the configured Origin and Host, and the CSRF cookie and token issued by the UI. The response contains only the decision and checkpoint ID. The `approvalId` identifies the Kognita approval; it is distinct from the local checkpoint ID.

`GatewayApprovalAdapter` uses a separately deployed service implementing the approval verify and decision endpoints. Kognita 0.9.0's `kognita serve` provides inference paths, not those approval endpoints or `/v1/decide`. Its Python approval operations use `continue_run`, `mark`, and `confirm` with an application-managed session and evidence writer. An integration must provide the corresponding service or an `approvalAdapter` that connects to its trusted Kognita environment; do not assume the inference server implements these routes.

For HTTP integrations, `GatewayApprovalAdapter` calls `POST /v1/approvals/:approvalId/verify` and `POST /v1/approvals/:approvalId/decision` on a trusted approval bridge. These endpoints are not supplied by the inference server. Numeric Kognita approval IDs are normalized to strings at suspension and used consistently in the inbox and resume flow.

`PythonApprovalAdapter` provides a subprocess integration for Kognita 0.9.0. By default it runs `python3 -m kontexa.approval_bridge` with a single JSON request on stdin and reads a single JSON response from stdout. Configure `pythonExecutable`, `module`, `timeoutMs`, and optionally `env` or an application-supplied `transport`. The request contains `action`, `request`, `context`, and, for a decision when present, `humanCredential`; credentials are never passed in command arguments. The adapter checks approval and decision references and fails closed on errors, mismatches, invalid output, or timeout.

The reference helper is in `python/src/kontexa/approval_bridge.py` (also distributed in `src/kognita_approval_bridge.py`). Install the Python package or configure `PYTHONPATH` to locate it. Set `KONTEXA_KOGNITA_RUNTIME_MODULE` to an application-owned Python module exposing `verify(request, context)` and `decide(request, context, human_credential)`. That module must configure the real Kognita session and evidence writer and delegate to Kognita's `continue_run`, `mark`, and `confirm` operations. The helper fails when the hook is absent and does not generate approvals or evidence. Secure the subprocess environment and IPC as sensitive data.

The approval UI sets a `SameSite=Strict` CSRF cookie and supplies the matching `X-CSRF-Token`. Each decision POST must include the configured `Origin`, matching `Host`, JSON content type, cookie, and token. The server derives the approver identity from `authenticate`, never from the request body. Use HTTPS in production and store the encryption keys separately from checkpoint files; filesystem permissions alone do not encrypt the checkpoint store.

## Tools and sandbox profiles

`createEnvironmentProfile` configures a workspace root, read-only mode, file and output limits, execution timeout, command and environment variable allowlists, egress hosts and schemes, redirect limit, and whether private network addresses are permitted. Defaults deny writes and network access. `validateEgressUrl` checks each URL against the scheme, host and port rules and denies private address literals by default. Configure allowed hosts as hostnames with an optional port; host entries match exactly; explicit wildcard entries such as `*.example.com` allow subdomains.

`registerGovernedTools(dispatcher, { profile, secretResolver, fetch })` registers `file_read`, `file_write`, `file_list`, `shell_execute`, and `browser_fetch`. Its return value is an array of OpenAI-compatible function definitions for the runtime. Each handler runs only after the dispatcher obtains an allowing Kognita decision. Human approval suspends the run. Shell execution uses argument arrays and a minimal environment; command names and inherited environment variables must be explicitly allowed. Local shell execution requires `unsafeUnisolatedShell: true`; secret environment names must also appear in `allowedSecretEnv`. Browser requests check redirects and can use a custom fetch-compatible hook. Sensitive request headers use `secretHeaders`, and shell secrets use `secrets`; their values must be references in the form `secret://name`. The resolver receives the reference, workload credential, tool name, and destination only after approval. For inbox resumes, supply a fresh credential with `workloadTokenProvider`. Resolved values and common encodings are scrubbed from outputs and errors.

These controls do not provide OS isolation: an allowed executable can access resources available to its operating-system account, and hostname allowlisting does not pin DNS results. Run tools in an independently isolated sandbox with filesystem and network restrictions, trusted binaries, and DNS controls. Concurrent filesystem changes can race path validation. Custom fetch hooks must honor manual redirect handling and abort signals and must not perform unvalidated navigation themselves.

## Kognos connection

`registerKognosTools(dispatcher, { proxyUrl, profile })` registers the Firm Brain tools `whoami`, `get_truth_map`, `get_context_pack`, `get_playbook`, `resolve_source`, `get_passage`, `list_signals_since`, `propose`, and `health`. The proxy URL must be allowed by the environment profile. Calls require a workload credential and purpose, and pass through the dispatcher decision before the MCP proxy. `KognosClient` provides governed calls and `proposeMemory` for proposal-only memory write-back. Tool results include citations returned by the service; an empty citation list means none were returned. Configure Kognita to enforce the caller's entitlements and purpose.

## Skills, routines and delegation

`SkillRegistry` registers pinned semver manifests with a canonical SHA-256 hash. Activation checks the tool and permission requirements and asks Kognita for a decision. Bind the resulting tool allowlist to the runtime using `allowedTools`. `RoutineRegistry` accepts interval schedules and named events with simple payload schemas; `RoutineRunner` gates each firing through Kognita and deduplicates it in memory. Persist deduplication externally when multiple processes or restarts must share it.

`DelegationRunner` checks the child's tools, entitlements, scopes, permissions, purpose, subject, profile hash, depth and step budget against the parent before asking Kognita. Pass the resulting lineage, tool allowlist and step cap to the child runtime. The caller must supply trusted parent authority and a child runner configured with the matching sandbox profile. Workload tokens are supplied per call and sent to the decision endpoint in the authorization header.
