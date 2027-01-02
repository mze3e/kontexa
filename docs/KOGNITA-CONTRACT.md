# How Kontexa and Kognita talk: proposal

The original contract below describes the released packages. See the implementation notes at the end for the mounted tool path and the opt-in delegated model client.

## What is broken

Tested with Kontexa at `1e82523` against `kognita serve` from the Kognita 0.9.0 package. Kognita `main` (`6eb91c6`) was read, not run.

| Part | Today | Effect |
|---|---|---|
| Model calls | Kontexa sends `X-Kognita-*` headers. Kognita reads `agent_name`, `agent_credential` and `delegation_id`. | Refused. |
| Model replies | Kontexa requires a decision ID, evidence ID and citations. Kognita returns none. | Rejected even when Kognita allows the call. |
| Tool decisions | Kontexa calls `/v1/decide`. Kognita has no such path. | No tool can run. |
| Approvals | Kontexa calls `/v1/approvals/...`. Kognita has no such paths, and the tool proxy does not return the approval ID. | No run can be suspended and resumed. |
| Runs | Kontexa makes up a run ID. Kognita expects a run it already knows. | Read in code, not tested: the tool proxy refuses an unknown run, and withholds sensitive answers that have none. |
| Argument hash | The two hash the same arguments differently, for example when a name has an accent. | An approval check would fail on such text. |

Kontexa's README already says that `/v1/decide` and the approval paths are not part of Kognita. It does not say that model calls fail.

## Kontexa works alone, and works with Kognita

Kontexa runs without Kognita. See "Running alone" in the README.

Kontexa talks to two standard endpoints, and does not know what is behind them:

- a model endpoint that speaks the OpenAI format
- tool servers that speak MCP

| | Alone | With Kognita |
|---|---|---|
| Model endpoint | Any OpenAI-compatible server | `kognita serve` |
| Tools | The tool servers directly | The same servers, behind `kognita serve --mcp` |
| What limits the agent | Kontexa's own tool list, step cap and human approval | Kognita's policies, budgets and approvals |
| Record | Kontexa's run events. Not evidence, and never described as evidence. | Kognita's evidence chain |

Connecting Kognita is a change of configuration, not of code. Three rules keep that safe:

1. **The mode is set when Kontexa starts and shown in every run.** An agent cannot change it.
2. **No fallback.** With Kognita configured, a failure or a reply without `governance` stops the run. Kontexa never carries on alone.
3. **Kontexa imports nothing from Kognita.** All Kognita-specific code sits in one adapter that can be left out.

The claim "every action goes through Kognita" is then true only in the second mode.

### The allowed connections

| Setup | Model calls | Tool servers | Kognos |
|---|---|---|---|
| Any agent with Kognos, no Kognita | The agent's own business | The agent's own business | Direct, over MCP, to store and retrieve |
| Kontexa alone | Direct | Direct | Direct, if used at all |
| Kontexa with Kognita | Only through Kognita | Only through Kognita | Only through Kognita |

There is no setup in which Kognita is connected and some calls go around it.

### What makes the last row hold

Kontexa's code refusing to call anything else is not enough, because an agent that can run a shell command can open its own connection. Three things outside Kontexa's code close that:

1. **No keys.** Kontexa holds only its own Kognita credential. Kognita holds the model and tool credentials.
2. **No route.** The deployment lets Kontexa and its tools reach only Kognita on the network.
3. **No other door.** The tool servers, and Kognos, accept calls only from Kognita.

`kontexa doctor` should test the first two at startup, and the run should not start if either fails.

### Kognos without Kognita

- Kognos needs its own MCP server. It has none today.
- An agent can store and retrieve directly. Each stored note records which agent wrote it and that it is unverified.
- Access is set in the server's configuration, never by what the agent claims about itself.
- A vault is either open to direct connections or connected to Kognita, never both. Otherwise an ungoverned agent could write what a governed agent later reads as approved.
- When a vault is connected to Kognita later, notes stored before that stay marked unverified until someone approves them.

## The one principle, with Kognita

**Kognita either performs an action or releases it. Kontexa never performs an action because it was told "allowed".**

Today's `/v1/decide` design asks Kognita for permission and then lets Kontexa run the tool itself. That control holds only while Kontexa behaves, which is governance by instruction. Kognita's tool proxy already does it the right way: the tool is contacted only after release.

## Proposal

Sections 1 to 4 apply when Kognita is connected.

### 1. Model calls

- Kontexa sends the headers Kognita reads: `agent_name`, `agent_credential`, `delegation_id`, `principal`, `purpose`, `run_id`.
- Kognita adds a `governance` object to the reply: `decisionId`, `evidenceId`, `citations`, and `approvalId` when a person must decide. It is an extra field, so existing callers are unaffected.

Setup note from testing: the delegation's data scope must name the model, or every call is denied with `S3-DELEGATION`.

### 2. Tools

- Every tool call goes through `kognita serve --mcp`. `/v1/decide` is removed from Kontexa.
- Kontexa's own tools (files, shell, browser, fetch) move into a small tool server. Alone, Kontexa calls it directly. With Kognita, it sits behind the proxy.
- With Kognita, that server must accept calls only from the proxy. Without this there is still a way around Kognita. It can be done with a shared secret or signature that Kontexa's agent process cannot read, plus network isolation.
- The proxy returns the same `governance` object on success (in MCP's `_meta`) and on refusal (in the error data).
- The proxy passes the tool server who is calling (agent, run, decision). Today it forwards only the request itself, so a tool server cannot keep one agent's files from another's.
- To check before building: the proxy does not forward MCP session IDs, which some tool servers need. I have not tested it against Kognos.

Delegating to a sub-agent and starting a routine are actions inside Kontexa. They should be tools behind the proxy too, with Kontexa as the server that performs them.

### 3. Runs

Kognita gains a call that lets an authenticated agent open a run, bound to the agent, the person, the purpose and the delegation. Kontexa uses that ID for every model and tool call, and Kognita's budgets apply to it.

### 4. Approvals

1. Kognita answers `HUMAN_APPROVAL` with an `approvalId`. Kontexa saves the run and stops.
2. A named person reads and decides the approval **in Kognita**, through new read and decision calls. An agent's credential cannot use the decision call.
3. Kontexa sends the same call again. Kognita releases it only if a live approval matches that exact request. Kognita already works this way for retries.

Kognita computes and compares the argument hash. Kontexa stores what Kognita returns and stops computing its own. The Python approval bridge is retired.

Kognita has no way today to check who an approver is: the approval function accepts a name. The decision call must check it.

## Order of work

| Step | Repository | Change | What then works |
|---|---|---|---|
| 0 | Kontexa | Separate the runtime from Kognita: two standard endpoints, one Kognita adapter, a fixed mode | Kontexa alone |
| 1 | Kognita | `governance` object on model and tool replies, with approval ID | |
| 2 | Kontexa | Right headers, read `governance`, a test against a real Kognita in CI | Model calls |
| 3 | Kognita | Open a run | Sensitive content and run budgets |
| 4 | Both | Tools behind the proxy, caller identity forwarded, `/v1/decide` removed | Tools |
| 5 | Both | Approval calls with approver checks | Suspend and resume |

Step 2 includes the real-Kognita test because Kontexa's current tests use a stand-in that agrees with Kontexa, which is why this went unnoticed.

Everything on the Kognita side is in `kognita serve`. The core keeps its dependencies and still needs no network. Releases of both packages are yours.

## Not covered here

The other review findings are Kontexa-only fixes: a blocking outcome inside `governance` being ignored, routines that give the model no tools, and an approval that can be reused without a checkpoint store.

## Decisions for you

1. **With Kognita connected, all tools behind the proxy and no `/v1/decide`?** I recommend yes. It is more work than adding the endpoint, but the endpoint would leave Kontexa able to act without Kognita.
2. **How does an approver prove who they are?** I recommend they sign with their own key, as you chose for policy changes, so there is one mechanism. A company sign-in token is the alternative and is easier for people to use.
3. **Where does the Kognita work go?** It is not on the 1.0 RC1 list. I recommend keeping it out of RC1 so the regulatory work is not delayed.
4. **Alone, may Kontexa hold a model provider key?** Today it refuses any credential. I recommend allowing one only in this mode, read from the environment and never written to a checkpoint or log.

### Step 4A implementation note

With a connected Kognos mount, pass the live delegation ID as
`delegationId` to `registerKognosTools` or `KognosClient`. Use the same
proxy origin and a Kognita-issued run ID. The mounted client sends one
MCP request with the workload credential. Only a release with decision
and evidence IDs and citations can return a result. This is opt-in so
existing deployments retain their current contract while they migrate.
The mounted path currently exposes whoami, get_context_pack and get_passage.

For a write-enabled mount the client also offers `propose` and
`apply_proposal`. The first records a signed relationship proposal.
The second takes the same arguments plus `proposal_id`. It writes the
note only after separate Kognita approval. A hold stops the call. Retry
the same request after approval in Kognita. See Kognita's docs/kognos.md
for the verifier signature and deployment requirements.

Mount registration defaults to reads. Set `allowWrites: true` only in
trusted deployment configuration for a matching write grant. The proxy
still verifies delegation and authorizes each action. Changing this setting
changes the checkpoint profile.

For a mounted tool, resumeFromCheckpoint validates the checkpoint and
resubmits the exact call through MCP with fresh workload credentials.
The retry value does not grant approval. Only Kognita can release the
tool after checking the server-side decision. A new hold transfers the
continuation to a successor checkpoint. Reconcile an unknown write with
the operator before retrying.

### Delegated model calls

Configure `KognitaGatewayClient` with `gatewayUrl` and a trusted
`delegationId`. Supply the agent ID, principal ID,
purpose and workload token in the run context. Scope the delegation to the
model. The client requires a gateway acknowledgement and a governed ALLOW
with decision ID, evidence ID and citations. It refuses missing identity,
old gateways without acknowledgement and all non-ALLOW outcomes.

The model provider is simulated in the paired HTTP test. A held model
call suspends to a checkpoint and resumes through
`resumeFromCheckpoint` once Kognita releases the retried call with
ALLOW; `runtime.js` and the retry workflow test at
`test/model-governance.test.mjs:60-102` cover this. Migration of
general proxy tools remains separate work.

When a delegated runtime starts without a run ID, it opens one with
`POST /v1/runs` and an empty JSON object. The gateway binds the root
delegation to one budget across retries. Explicit IDs still undergo
server validation. The paired gateway sets 32 calls and one hour per
delegation. Use a new authorized delegation for a new budget. A refused
open stops execution before the model call. Use HTTPS outside loopback.

### Authenticated MCP tool calls

A host can select `KognitaMcpDispatcher({proxyUrl, delegationId, tools})`
with the same delegation as its model client. Use the exact /mcp URL
and a fixed array of permitted tool names. Each dispatch sends one call
through Kognita. No local handler executes. A missing attestation or failed
reply stops the run. Reconcile uncertain effects before trying again.

Run `createProxyToolHandler({credential, tools})` in a separate process
reachable only from the proxy. Supply a separate randomly generated
32-byte credential encoded as lowercase hex to that process and Kognita
only. Use TLS outside loopback. Tool code must scope access to the verified
identity supplied as the second argument. Return MCP content that the
agent's field policy permits. Never echo the credential or HTTP headers.

A call that needs approval suspends the run. Kontexa accepts the hold only
as a complete refusal from the proxy that names one pending approval with
its decision and evidence. An operator signs the decision in Kognita, as its
docs/authenticated-mcp.md describes. resumeFromCheckpoint then sends the
same call again with fresh workload credentials, and no local approval can
release it. If the approval is still pending, a new checkpoint replaces the
old one. A refused, failed or uncertain retry closes the checkpoint, so it
is never sent again. Reconcile it in Kognita first.

This stage supports stateless calls to explicitly named tools. Tool
discovery, session forwarding, native tool migration, routines and child
delegation remain outside this dispatcher.
RoutineRunner and DelegationRunner refuse to be created with it.

### Isolated runtime preflight

Use `kontexa doctor --isolated --gateway http://127.0.0.1:8080` in the
agent namespace. The runtime with KognitaMcpDispatcher requires a Linux
network namespace with only loopback and literal loopback endpoints.
Expose only the two approved relays inside that namespace. The host must
drop network administration privileges, close inherited sockets, isolate
the filesystem and restrict relay destinations. The check cannot establish
these host properties or inspect other local services. A network namespace
alone cannot restrict which processes can access a local port.

The delegated model runtime also refuses recognized provider credentials
and backend secrets in the environment before startup and checkpoint resume.
This check cannot discover arbitrary renamed secrets or keys on disk.
Standalone local mode keeps its existing credential handling. The ordinary
doctor command checks reachability without certifying deployment isolation.

### Read-only file backend

Use `createProxyFileHandler({credential, bindings})` on the private tool
host. Each binding has a host-controlled absolute workspaceRoot, an identity
containing agentId, principalId, purpose, delegationId and runId, a files
array of `{path, classification}` with permitted basenames, and a
maxClassification. Labels are C0, C1 or C2. Startup fails for a missing label,
a label above maxClassification, restricted (C3) material, or a file that is
not UTF-8 text. Only use trusted immutable
source directories during startup. The host loads selected files once
through the sandboxed reader. It rejects links and serves only that snapshot.
Restart with fresh bindings to rotate the scope or change contents.

Register file_read and file_list with the agent's proxy dispatcher and
Kognita deployment. Each reply carries its label. Kognita treats it as a floor,
classifies the text itself, and withholds the reply when it exceeds the
approved tool permission or the run ceiling. A C2 reply needs a permission
with client_data set. The list is limited to approved basenames and
carries the highest label of its files. Reads take
a single path. Never put credentials into a published workspace.
Writes, shell commands, outbound requests, child agents and routines
are excluded from this backend.
