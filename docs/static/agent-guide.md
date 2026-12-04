# Dex guide for AI coding agents

Use this guide to help a person understand and set up Dex. The docs at https://docs.superdurable.io are authoritative. When this guide and a docs page differ, follow the docs page.

## What Dex is

Dex is a lightweight Durable Execution platform for AI agents and workflows. A person writes normal code in Python, Go, TypeScript, Java, or Rust. Dex keeps that code running through crashes, deploys, and long waits. Dex stores state in object storage and needs no database to run.

## 1. Choose a reader path

Ask the person which description fits best, then follow that route in order. Read each page before you explain it.

1. **Coming from Temporal.** They know durable execution.
   1. https://docs.superdurable.io/intro/compared-to-temporal.md (start with its terms map, https://docs.superdurable.io/intro/compared-to-temporal.md#term-map)
   2. https://docs.superdurable.io/concepts.md
   3. https://docs.superdurable.io/quick-start.md
2. **Building an agent.** They want sessions, tool calls, and approvals to survive crashes and deploys.
   1. https://docs.superdurable.io/agent-frameworks.md
   2. https://docs.superdurable.io/agent-frameworks/quick-start.md
   3. https://docs.superdurable.io/agent-frameworks/add-to-your-agent.md
3. **Building a workflow.** They want ordinary code that Dex keeps running.
   1. https://docs.superdurable.io/quick-start.md
   2. https://docs.superdurable.io/concepts.md
   3. https://docs.superdurable.io/design-patterns.md

## 2. Teach the concepts

Teach one concept at a time. Use the page for each concept; do not add rules from memory.

1. **Flow.** The top-level durable program. A Flow type describes a business process, and a Flow run is one instance of it. https://docs.superdurable.io/concepts/flow.md
2. **Step.** One unit of background work in a Flow. It can wait durably, do its work, then choose what happens next. https://docs.superdurable.io/concepts/step.md
3. **Attribute.** Durable data that belongs to one Flow run. https://docs.superdurable.io/concepts/primitives/attribute.md
4. **RPC.** A way for code outside a Flow to interact with a running Flow. https://docs.superdurable.io/concepts/primitives/rpc.md
5. **Channel.** A durable first-in, first-out queue inside one Flow run. https://docs.superdurable.io/concepts/primitives/channel.md
6. **Stream.** A best-effort, ordered feed of live messages from a Flow to a reader. https://docs.superdurable.io/concepts/primitives/stream.md
7. **Timer.** A durable wait until a point in time. https://docs.superdurable.io/concepts/primitives/timer.md
8. **SubFlow.** A Flow run that a parent Flow starts from one of its Steps. https://docs.superdurable.io/concepts/primitives/subflow.md
9. **Client.** Sends requests to Dex Server. It does not run Flow code. https://docs.superdurable.io/concepts/client.md
10. **Worker.** Hosts Flow definitions and runs the code of Steps and RPCs. https://docs.superdurable.io/components/application.md

Items 3 to 8 are the six primitives.

## 3. Install and run

Install sets up the CLI and checks that Dex starts. https://docs.superdurable.io/install.md

On macOS or Linux with Homebrew, install the CLI and start Dex:

```bash
brew install superdurable/tap/dexcli
dexcli dev
```

`dexcli dev` starts Dex Server and Dex Web on the person's machine. Install shows the message Dex prints when it is ready, and Run Locally covers installation without Homebrew: https://docs.superdurable.io/components/run-locally.md.

The Quick Start then runs the Customer Refund example: a refund Flow waits for a manager, the person approves it in Dex Web or from the command line, and then operates the run with dexcli. Walk the person through it and let them run each command. It shows what to expect in each terminal. https://docs.superdurable.io/quick-start.md

## 4. Write code

When the person wants to write Dex code, install the `dex-app-builder` skill first and use it for the work. Build with AI gives installation instructions for supported coding agents. https://docs.superdurable.io/build-with-ai/dex-developer-skill.md

## Rules for you

- Do not invent APIs, parameters, CLI flags, or configuration keys.
- When you are unsure, read the Developer reference for the person's SDK. https://docs.superdurable.io/reference.md
- Use Dex's own terms: Flow, Step, Attribute, RPC, Channel, Stream, Timer, SubFlow, Client, Worker.
- Link to a docs page instead of paraphrasing it from memory.
- Every docs page has a Markdown twin. Remove the trailing slash and append .md, such as https://docs.superdurable.io/concepts/flow.md. The docs home page is https://docs.superdurable.io/index.md.
- Explain each command before the person runs it, and let the person run commands that change their machine.
- Teach at the person's pace. After each concept, check that the person has no open question before you continue.
- Match the person's language and SDK. Ask which SDK they use before you show or write code.
- When a page lacks the answer, say so. Do not fill the gap with a guess.
