# Stage 1: product discovery and the business contract

Resolve the business model from the request, retained answers, the existing
host, and its source. Record reasonable defaults and continue. Never ask
users to choose SDK methods, approve compile fixes, or approve the same scope
twice. A short business request need not become a questionnaire.

## What to resolve

From the supplied intent first:

- actors (the process maintainer, managers, operators, approvers, end users,
  participants, and external systems), each actor's authentication boundary,
  and what authenticates users and maps roles to permissions at the trusted
  boundary, such as an identity provider or reverse proxy;
- each human Action and its stable, granular permission;
- the business identity, the source of the unique Flow ID, the start
  trigger, and duplicate-start behavior;
- the typed start input and completion output, the happy path, and every
  terminal business outcome, including results that happen in another
  system;
- human decisions, required fields, deadlines, reminders, and escalation;
- retryable provider failures versus business rejections, unknown external
  mutation outcomes and their query-first reconciliation, cancellation,
  recovery, cleanup, audit, and operator intervention;
- the facts the business compares runs by, such as plan or region. Record
  how the run shows each outcome and fact: a Step it enters, an Action, or a
  scalar Attribute. See
  [runs that can be measured](backend-implementation.md#runs-that-can-be-measured-and-improved);
- durable facts with their owning identity, read and write paths, volume,
  contention, search, retention, and cleanup;
- searchable indexed fields, detail display fields, and every management
  list, detail, action, assignment, edit, progress, and recovery need;
- candidate top-level Flows, and the RPCs or messages between Flows that
  each business event would cause;
- sensitive data, which stays out of IDs, logs, Streams, and generated
  artifacts. Data that must stay unreadable to Dex Server, its storage, and
  its operators needs
  [payload encryption](core/data-handling.md#sensitive-data-and-payload-encryption)
  and stays out of IDs, names, and Attributes the server compares;
- external systems, each a public product or an organization-controlled
  internal service;
- the [UI question](#ui-question) and, for each external system, the
  [Connector question](#connector-question).

## Actor, role, operation, and permission matrix

List actors first, then derive the smallest authorization model. Start with
one `admin` role for trusted maintainers and operators. A requester,
subscriber, participant, or external system is an actor, not automatically a
role.

| Actor | Authentication boundary | Goal and visibility | Actions and permissions | Role | Evidence for another role |
| --- | --- | --- | --- | --- | --- |
| Trusted maintainer or operator | authenticated host or reverse proxy | all required operational state | granular approval, edit, recovery, and configuration permissions | `admin` | none by default |
| Requester or participant | product-specific | only confirmed participant-facing state | typed start, response, or Action when required | none by default | a distinct authenticated membership plus different visibility or operations |
| External system | Connector or integration identity | only the required exchange | typed Trigger, RPC, or event | none | never derive a human role from an integration identity |

- Add a role only when a confirmed, separately authenticated group needs a
  different view or set of operations. Never create one role per actor,
  lifecycle stage, Action, or permission; collapse an unjustified role into
  `admin`.
- Keep Action permissions granular even when `admin` holds all of them.
- Record authentication, authorization, audit, and reason requirements.

## Flow-boundary decisions

For each candidate data set or process, record its authoritative owner,
retention and cleanup, independent waits, Timers, and terminal outcomes,
what it would add to the existing Flow, and the RPCs or messages between
Flows per frequent event. Then ask:

1. Does it have a different authoritative owner and retention or cleanup
   lifecycle?
2. Does it have its own waits, Timers, and terminal outcomes, such as
   `verified` or `expired`?
3. Would keeping it in an existing Flow force that Flow to retain, clean up,
   or coordinate unrelated state?
4. Would the split make the Flows exchange RPCs or Channel messages on
   frequent events, such as every user operation, external callback, or
   poll?

Create an independent top-level Flow only when 1 to 3 are yes and 4 is no;
see the exception in [Flow boundaries](core/flow.md#find-the-flow-boundary).
Otherwise keep the work in the existing Flow's Steps, Attributes, or
AttributeMaps. Field count, source size, stage count, retry policy, code
reuse, provider neutrality, and ordinary parallelism never justify a new
top-level Flow. Calls between Flows are fine for rare events: a start, a
completion, a cancellation, or an explicit user command. Keep a deadline
such as inactivity in the Flow where the operations happen. Keep long-lived
authoritative facts in their stable owner, and temporary validation or
failure state in its short-lived owner.

For each candidate unit of work, record whether it shares the business
lifecycle, its parallel-Step or batching option, and whether it needs its
own lifecycle, history, or retries; then decide Step, top-level Flow, or
SubFlow. Prefer parallel Steps inside one Flow: static or dynamic parallel
Steps, a Join, Channels for quorum, batching, typed RPCs, and helper
functions. Use a SubFlow only when the child needs its own lifecycle,
history, or retries, or one fan-out is very large, and define the child's
input, output, cancellation, and failure handling. Code reuse or provider
abstraction alone calls for helper functions.

## Storage decision

Default every durable fact to Dex before you propose an external dependency.
For each fact or collection, record its owning Flow or business identity,
retention and cleanup, reads and writes, volume and contention, the Dex
primitive and access path
([backend storage](backend-implementation.md#dex-first-storage)), and any
proven external-store gap. Cross-Flow reuse alone is not a gap.

Do not choose PostgreSQL, another database, a cache, an ORM, an outbox, or a
shadow read model only because data must persist or may need more queries
later. First evaluate partitioning, chunking, exact loads, indexed
Attributes, typed RPCs, and Attribute Store sync. Require an external store
only for a specific unsupported need: complex or ad-hoc indexes, full-text or
vector search, high-concurrency access to one hot record, relational joins or
multi-record transactions, or large analytical scans. Record the exact
operation, scale or SLO, authority, synchronization, failure, and
reconciliation design.

Attribute Store sync also adds an external PostgreSQL database; use it only
for a confirmed query gap, instead of application dual writes, while Dex
stays authoritative. When you choose it, record the Flow ID format behind
any row-key template, because that format becomes a storage contract, and
whether keyed AttributeMap records need their own rows. The
[Attribute Store sync reference](https://docs.superdurable.io/reference/server/attribute-store-sync)
has the row-key and table rules.

## UI question

Ask the user once, in the same batch as the other open questions, which UI
they want, unless the request already answers it:

- **their own UI**, such as a participant portal, a branded application, or
  screens for their own users;
- **Dex Web** for operations and management;
- **both**, often their own UI for end users and Dex Web for operators;
- **neither**, when callers only use the application API.

With Dex Web deployed, still confirm what supplies authentication,
role-to-permission mapping, tenant isolation, and the trusted reverse proxy
in front of it.

### Dex Web management mapping

When the user chose Dex Web, define for each management operation it serves
the indexed Attributes, Summary and Display RPC fields, Action RPC input and
metadata, condition, and permission.

| Management need | Dex Web capability |
| --- | --- |
| List and filter business records | Each record is a Run; search criteria are indexed Attributes, extra list fields come from the Summary RPC. |
| Inspect one record | Detail fields and UI slots from the Display RPC. |
| Perform a business operation | An RPC with Action metadata, a typed input form, a current-state condition, and one permission. |
| Find assigned or actionable work | Work Queue finds Runs from permission history; opening a Run rechecks Action eligibility. |
| Change simple business fields | Editable scalar Attributes declared in the Display RPC. |
| Inspect progress and failures | The Run timeline, Step graph, execution details, and recovery information. |

## Connector question

For each external system, ask the user once whether they want a released
Connector for it, unless the request already answers it. Load
[Connector architecture](connector-architecture.md) only when they do, and
build the Connector capability matrix with its
[discovery procedure](connector-architecture.md#released-capability-discovery).

When the user declines, the application calls the system from its own Step
code in `Execute`. Each call keeps an idempotency identity and recovery. Its
credentials stay out of code and Flow state.

Mark a service internal only when the organization owns and controls it.
When the user chose a Connector for an internal service, follow the
[internal connector library decision](connector-architecture.md#internal-connector-library-decision).

If the process begins from an external source the user chose a Connector
for, such as Slack or email, model it as a Connector Trigger. Otherwise the
application API receives the event: verify the provider signature or an
equivalent proof, deduplicate by the stable provider event ID, and correlate
the event to its Flow. Either way, the application decides whether the event
starts a Flow or invokes a typed RPC.

## Confirmation artifact

Before code, provide:

1. the actor, role, and permission matrix, with every non-`admin` role
   justified;
2. a numbered lifecycle with decisions and terminal outcomes;
3. the Flow-boundary records: every top-level Flow, every candidate
   collapsed into a Step, RPC, or helper, and the reason for any SubFlow;
4. the UI answer and the application API operations the UI or callers need;
5. when the user chose Dex Web, the management mapping;
6. the proposed Flow, Step, state, message, Timer, RPC, and Connector
   boundaries;
7. the storage records and any evidence-backed external-store gap;
8. the Connector answer for each external system and, for each chosen
   Connector, reuse, contribution, internal-library decisions, and release
   status;
9. unresolved tradeoffs.

When a consequential choice remains open, ask for explicit confirmation; a
casual discussion reply is not approval to implement.
