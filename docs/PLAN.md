# Kontexa plan

Dec 21, 2026 · @Ahmed Muzammil

Kontexa is an open-source agent runtime: it runs real agents across channels and acts. It runs alone, or with Kognita, which then decides, cites and evidences every model call and tool call it makes.

## The stack

Four open-source parts, each with one job, so a commercial product can sit on top without rewiring the core.

| Part | Job | Holds |
| --- | --- | --- |
| Kontexa | Runs agents and acts | Agent loop, sessions, skills, routines, channels; no policy, no standing credentials |
| Kognita | Decides, cites and evidences: the deterministic runtime governance control plane | Policies, registers, approvals, the tamper-evident evidence chain |
| Kognos | Serves governed context: the Company Brain data plane, inside the Kognita family | Search, ontology extraction, context packs, derived indexes |
| Kognibase | Holds the Markdown files: the canonical Git-versioned vault inside Kognos | Source notes, entity notes, typed links, front matter |

The rule that holds it together: **Kontexa never reads Kognibase directly. With Kognita connected, it calls everything through Kognita, Kognos included.**

| Setup | Models and tools | Kognos |
| --- | --- | --- |
| Any agent with Kognos, no Kognita | The agent's own choice | Direct, over MCP |
| Kontexa alone | Direct | Direct, or not used |
| Kontexa with Kognita | Only through Kognita | Only through Kognita |

The setup is fixed when the runtime is created, and there is no fallback from Kognita to a direct call. [The contract with Kognita](KOGNITA-CONTRACT.md) has the details. Unless it says otherwise, the rest of this plan describes Kontexa with Kognita.

Kognita is not a bundle of prompt frameworks. PINPOINT and BLUEPRINT are separate design frameworks; Kognita is the runtime that authorises before retrieval, fails closed, and records why.

## Architecture

With Kognita, channels feed one runtime; the runtime reaches models, tools and Kognos only through Kognita.

*Diagram: Every model and tool call leaves Kontexa through Kognita (Kontexa runtime architecture · channels, runtime, Kognita, targets)*

Web app\
Chat channels\
API\
In-page (optional)\
AG-UI events\
Kontexa runtime · no policy, no standing credentials\
Agent loop · step caps\
Sessions · agent roster\
Skills · and routines\
Sandbox · files, shell, web\
Suspend · and resume\
model calls\
tool and MCP calls\
Kognita control plane · AI gateway · MCP proxy and decide() · run budgets · approvals · egress guard · tamper-evident evidence chain\
Model endpoints · OpenAI-compatible, on-prem\
Tools and MCP servers · business systems\
Kognos · governed context, Kognibase

In this setup there is no arrow from the runtime straight to a model, a tool or Kognibase: Kontexa holds no keys or credentials that would make one possible.

## Runtime capabilities

Kontexa is a full agent harness in the class of Hermes or OpenClaw, built so that every capability lands on a Kognita control rather than its own.

| Capability | What Kontexa provides | Kognita control it relies on |
| --- | --- | --- |
| Agent loop | Plan, act, observe, with a hard step cap per run | Run budgets: call count, wall clock, classification ceiling, cost |
| Workspaces and sessions | Isolated workspaces, persistent sessions, conversation state | Use-case register: each workspace maps to a registered use case |
| Agent roster and identity | Named agents, each with its own manifest, model and skills | Agent registry, workload credentials, kill switch |
| Native tools | Files, shell, browser | `decide()` per call; autonomy levels constrain verbs |
| MCP client | Connects any MCP server, Kognos included | MCP proxy: every MCP call is decided and evidenced |
| Skills | Versioned, parameterised skill packages | Skill version pinned in the agent’s deployment hash |
| Routines and triggers | Scheduled and event-driven runs | Approved system triggers; a trigger stays a system actor |
| Memory | Writes only as proposals, never direct | `propose_memory` and verification; institutional memory needs the Knowledge Lead |
| Sandboxed execution | Environment profiles, egress allowlists, secret references resolved at call time | Egress guard; no standing credentials in Kontexa |
| Checkpoint, suspend and resume | Saves run state at `HUMAN_APPROVAL` and resumes on decision | Durable suspend and resume (Kognita 0.3) |
| Sub-agent delegation | Spawns child agents for sub-tasks | Child delegation within the parent’s run budget and authority |

## Governance by architecture

With Kognita connected, Kontexa has no path to a model, a tool or data that does not pass through Kognita, so a control never depends on an agent choosing to follow it.

- **Every model call** goes through Kognita’s AI gateway (`kognita serve`). Kontexa holds no provider keys and imports no provider SDK.
- **Every tool and MCP call** goes through Kognita’s MCP proxy or `decide()`. Native tools are registered Kognita tools, run only via `run_governed()`.
- **No policy language of its own.** Kontexa never decides; it asks.
- **Never auto-approves.** A `HUMAN_APPROVAL` outcome suspends the run until a named person approves that exact action.
- **No standing credentials.** Secrets are references resolved per call inside the sandbox, bound to the agent’s workload credential.
- **One audit trail.** Kontexa keeps no separate audit log; Kognita’s tamper-evident evidence chain is the record.
- **No browser-side trust boundary.** Masking in the browser is a convenience at most; classification and redaction happen in Kognita.

Outcomes are shown in EVOLVE vocabulary, mapped onto Kognita’s existing outcomes and autonomy levels:

| EVOLVE boundary | Kognita outcome | Meaning |
| --- | --- | --- |
| Always do | `ALLOW` | Safe, reversible, inside the mandate and already authorised |
| Ask first | `HUMAN_APPROVAL` | Consequential or client-facing; the agent prepares, a person decides |
| Never do | `DENY` | Outside this agent’s scope, enforced in its permissions |

| EVOLVE authority level | Kognita autonomy level |
| --- | --- |
| Suggest | L2 Recommend |
| Draft | L3 Draft |
| Act with approval | L4 Act after approval |
| Act alone | L5 Bounded autonomy |

The mapping follows the PWM ontology’s boundary-tier and autonomy-level schemes, so the UI wording and the decision record use the same terms.

## Channels

One runtime, many surfaces: every channel is a thin adapter that turns user messages into runs and streams results back over AG-UI.

| Channel | Use | Notes |
| --- | --- | --- |
| Web app | Main workspace: sessions, approvals, agent roster | First-party UI, built on AG-UI events |
| Chat channels | Teams, Slack or similar, where staff already work | Same agents, same identity and budgets |
| API | Other systems start runs and read results | Authenticated per calling system; triggers must be approved in Kognita |
| In-page (optional) | Point-of-work help inside an existing app, via `page-agent` | One channel among many, never the product |

Approvals raised in any channel can be answered in the web app, so a suspended run never depends on the channel it started in.

## Page context as an entitled read

Full-page and keystroke recording is dropped: it captures data before anyone has decided the agent may see it, which breaks Gate 1, authorise before retrieval.

When the in-page channel needs to know what the user is looking at, it works like any other read:

1. **Ask:** the agent requests a named read, such as “current form fields” or “visible client summary”, through a registered tool.
2. **Decide at Gate 1:** Kognita checks the envelope (who, purpose, subject, location) before anything is captured. A denial captures nothing.
3. **Capture only what was allowed:** the in-page adapter reads the scoped elements, not the whole DOM, and never keystrokes.
4. **Classify:** Kognita classifies the content and applies the egress guard before it reaches a model.
5. **Evidence by reference:** the evidence chain records the page reference, element selectors and content hashes, not raw copies of the page.

## Building blocks

Two pieces from the first draft stay, one in a smaller role, and one goes.

| Project | Licence | Decision | Role |
| --- | --- | --- | --- |
| [AG-UI](https://github.com/ag-ui-protocol/ag-ui) | MIT | Keep | Open event protocol between the Kontexa runtime and web or app UIs |
| [page-agent](https://github.com/alibaba/page-agent) | MIT | Keep, demoted | Optional in-page channel for point-of-work help; its model calls point at Kognita’s gateway |
| [CopilotKit](https://github.com/CopilotKit/CopilotKit) | MIT | Optional | Ready-made UI components that speak AG-UI |
| [rrweb](https://github.com/rrweb-io/rrweb) | MIT | Drop | Full session and keystroke recording conflicts with Gate 1 |

Kognita already ships adapters for Hermes Agent, OpenAI Agents, LangGraph and Pydantic AI, which are useful references for how Kontexa’s loop should hand each step to Kognita.

## Open-source boundary and the commercial layer

Kontexa, Kognita, Kognos and Kognibase stay MIT open source with clean interfaces; a commercial product consumes them rather than forking them.

- **Open core:** the runtime, channels, skills format, AG-UI events, Kognita adapters, and the canonical MCP contract shared with Kognos.
- **Commercial layer (separate track):** Opti, to be rebranded later as a commercial governed context engine for regulated industries. It is the full commercial implementation of the Kontexa, Kognita and Kognos landscape, built on top of the open layers.
- **Boundary rules:** no commercial-only hooks in the open core; commercial features ship as separate packages, skills, ontology packs or hosted services.
- **Licence:** MIT, matching Kognita and the MIT projects Kontexa builds on.
- **Governance:** contribution guide, security policy and a vulnerability disclosure channel.

## Roadmap

Governance wiring comes first. Running alone is a separate setup, never a way around a connected Kognita.

1. **Governed core:** agent loop with step caps, sessions, agent identity, all model calls via `kognita serve`, all tools via the MCP proxy and `run_governed()`.
2. **Approvals:** checkpoint, suspend and resume on `HUMAN_APPROVAL`, approval inbox in the web app, EVOLVE wording in the UI.
3. **Tools and sandbox:** files, shell and browser tools, environment profiles, egress allowlists, secret references.
4. **Kognos connection:** MCP client wired to Kognos through Kognita, memory write-back as proposals.
5. **Skills and routines:** versioned skills, scheduled and event-driven triggers approved in Kognita, sub-agent delegation.
6. **Channels:** chat channel adapters and the API, then the optional in-page channel with entitled page reads.

## Decisions

| Topic | Decision |
| --- | --- |
| Product shape | Open-source governed agent runtime, not an embedded page chat |
| Name | Kontexa |
| Running alone | Allowed: a fixed tool list, the step cap and human approval. Its run log is not evidence. |
| Governance | With Kognita connected, every model call via Kognita’s AI gateway; every tool and MCP call via Kognita |
| Models | Any OpenAI-compatible endpoint, including on-premises models, behind `kognita serve` |
| Audit | Kognita’s evidence chain only. Alone, there is a run log and no audit record. |
| Page context | Entitled reads checked at Gate 1; no session or keystroke recording |
| UI protocol | AG-UI |
| In-page | `page-agent` as one optional channel |
| First pilot | An internal relationship-manager front end, then other internal apps |
| Licence | MIT open core; commercial layer kept separate |

## Open questions

- [ ] Which chat channel ships first?
- [ ] Sandbox technology for shell and browser tools: containers, microVMs, or a remote sandbox service?
- [ ] Skills format: adopt an existing open skill format or define a Kontexa one?
- [ ] Language for the runtime: Python, to sit beside Kognita, or TypeScript, to sit beside the UI?
