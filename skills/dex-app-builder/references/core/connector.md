# Connector

A Connector integrates a Flow with an external provider: typed operations (Query and Mutation), Triggers for provider events, authorization, and optional configuration UI. Official Connectors are released separately from Dex.

- Use only released official Connector modules, and only what the [Connector catalog](https://connectors.superdurable.io/catalog.yaml) lists for the language. Never invent a Connector, an operation, a generated type, or a loader.

## Operations are Connector Steps

An operation-specific factory creates a Connector Step. The application maps the current Step input to the provider input and wires each result branch to a Step.

- The provider call runs in Execute with Dex retries, timeouts, and recovery.
- The result holds the operation output, a receipt, the selected branch, and a safe failure classification, but not the previous Step input. Persist business context in an Attribute, or pass it through an application Step first.
- A Mutation uses a stable idempotency key derived from the Step execution.
- A Query changes nothing when repeated. A Mutation the Connector marks safe to repeat makes no second effect under the same idempotency key. Every other Mutation, even one with a bounded resend limit, can make a second effect when repeated.
- When a Mutation's outcome is unknown, an operation with a bounded resend limit may resend within it, reading the write back first when the provider supports it. If the outcome stays unknown, the Connector selects the uncertainty branch ([Bounded resends](https://docs.superdurable.io/reference/agents/connector-tools#bounded-resends)).
- Wire the uncertainty branch to a Step that queries and reconciles. Application code never resends a Mutation before a reconcile confirms it did not happen.
- Only the happy-path branch must be wired. Selecting an unwired optional branch fails the Flow, which keeps the provider outcome visible for recovery.
- Use the operation-specific generated factories and a static connection name on every operation config, so Dex Web can configure the connection locally; see [Local Connector credentials](#local-connector-credentials).

## Triggers

A Trigger is a long-running event source outside the Flow. It delivers each event at least once, with the provider event ID and occurrence time.

- The application supplies the final filter, resolves the Flow ID, and maps the event to typed input.
- It starts a Flow or invokes a typed RPC on an existing Flow. A Trigger binding does not store an RPC name; the application registers the RPC definition the Trigger runner uses.
- A root start uses the provider event ID as its start Request ID and a deterministic Flow ID.
- For an RPC target, where the connector SDK sends a stable request ID, a transactional RPC applies each event's Flow changes at most once while Dex keeps that request ID ([RPC request IDs](https://docs.superdurable.io/reference/server/runtime-data#rpc-request-ids), [Connector Triggers](https://docs.superdurable.io/reference/agents/connector-triggers)). Otherwise the RPC target deduplicates in its own bounded state, under its own locks.
- A durable inbox records a matched event before the provider is acknowledged and replays pending deliveries after a restart. Use the Trigger runner path that provides it.
- A connection's credentials and each Trigger binding's matchers are separate. One connection can serve several Flows, each with its own binding filters.

## Credentials and connections

Flow definitions refer to a logical connection name, never to credentials.

- Credentials never go in Flow input, Attributes, results, receipts, Streams, logs, browser messages, or generated artifacts; the Connector resolves them from project configuration.
- Connection settings are read when the application constructs the named connection, so a settings change needs a restart. Credentials are resolved before each provider call, so reauthorization does not.

### Local Connector credentials

In `dexcli dev`, Dex Web can configure exact published official Connector modules ([local Connector setup reference](https://docs.superdurable.io/reference/web/local-connector-setup)).

- The Flow must use operation-specific factories, a static connection name, and static Trigger binding names. Generic factories, local replacements, unpublished versions, or version conflicts are not configurable.
- Dex Web writes a plaintext development store, `connections.json`, under the user's Dex directory or the directory passed to `dexcli dev`, with restrictive permissions that Dex enforces.
- The application reads it through its Connector SDK's project configuration loader, pointed at the file by an environment variable. Run one application per directory.
- Never write your own reader for `connections.json`. If the installed Connector SDK cannot read it, report that as a compatibility blocker.
- Deleting a stored credential does not revoke the provider grant.
- Never commit the file, copy it into an image or a deployed volume, or use it as a production secret store.

### Deployed Connector configuration

Dex Server and Dex Web provide no deployed Connector configuration, OAuth flow, or credential store; Dex Web's Connector setup runs only in loopback `dexcli dev`.

- A deployed application loads its connections at startup with the Connector SDK's project configuration loader, from a secret-free configuration document that a hosting platform or operator writes. The application never writes it.
- Decide with the user who writes the configuration, where it lives, and how the application reaches it, before handoff.
- Prove with the real application startup that every connection resolves its settings and credentials.
- Loader names and environment variables are in the Connector SDK documentation in the [Dex Connectors Library](https://github.com/superdurable/dex-connectors-library).

## Self-check

- Is every Connector a released official module, used through its operation-specific factory?
- Is the uncertainty branch of every Mutation wired to reconciliation?
- Does business context survive the Connector Step through an Attribute or an application Step?
- Does every Trigger start use a deterministic Flow ID and the provider event ID as Request ID?
- Are connection credentials absent from Flow state, logs, and responses?
