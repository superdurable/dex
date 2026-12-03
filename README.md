<p align="center">
  <a href="https://docs.superdurable.io"><img src=".github/images/dex-readme-wordmark.svg" alt="Dex" width="150" /></a>
</p>

<h3 align="center">Lightweight Durable Execution</h3>

<p align="center">
  <a href="https://github.com/superdurable/dex/stargazers"><img src="https://img.shields.io/github/stars/superdurable/dex?style=flat&amp;label=%E2%98%85&amp;color=08C" alt="GitHub stars" /></a>
  <a href="https://docs.superdurable.io"><img src="https://img.shields.io/badge/docs-docs.superdurable.io-008650" alt="Dex documentation" /></a>
  <a href="https://discord.gg/V9cMHXts98"><img src="https://img.shields.io/badge/Discord-5865F2?logo=discord&logoColor=white" alt="Join the Super Durable Discord" /></a>
  <a href="docs/legal/LICENSING.md"><img src="https://img.shields.io/badge/license-Sustainable%20Use%201.0-blue" alt="License: Sustainable Use License 1.0" /></a>
</p>

**Dex** is a highly performant and efficient durable execution platform for building reliable [AI agents](https://docs.superdurable.io/agent-frameworks) and workflows. Write normal code as a Flow of Steps, and Dex keeps it running through crashes, deploys, and long waits: every finished Step is saved, so an agent or a workflow picks up exactly where it left off.

Dex is created by [Quanzheng Long](https://superdurable.io/about/), core contributor to Uber Cadence (forked as Temporal), and the original creator of [iWF](https://github.com/indeedeng/iwf).

## Zero dependencies

<p align="center">
  <a href="https://docs.superdurable.io/components/server"><img width="860" alt="Fast and efficient: on one 16-vCPU Dex Server, 67.3k read Actions per second and 10.1k Step Actions per second, with a p90 read latency of 1.0 ms at 35k per second. Easy to operate: a 22 MB binary that needs 12 MB of memory to start, and stores everything in your object storage bucket." src=".github/images/readme-zero-dependencies-cards.png" /></a>
</p>

Dex runs on object storage alone: Amazon S3 or an S3-compatible service, Azure Blob Storage, Google Cloud Storage, or Aliyun OSS. There is no database, message queue, or coordination service to run: just one binary and one bucket, or neither on [Dex Cloud](https://docs.superdurable.io/components/dex-cloud). In our [benchmark](benchmark/), one 16-vCPU node peaked at about 8.4K SYNC Steps/s (the default, committed before the Flow moves on), 10.1K ASYNC Steps/s (committed just after), and 67K read RPCs/s.

<p align="center">
  <img width="860" alt="Simulation of the Dex architecture: Workers with their slots and disk caches, the active and standby Dex Server, Amazon S3, and runs that wait for a person." src=".github/images/readme-architecture.gif" />
</p>

### Dex vs Temporal

<p align="center">
  <a href="https://youtube.com/shorts/b0IyH3H5DpE"><img width="560" alt="Video: why Dex is more lightweight than Temporal" src="https://img.youtube.com/vi/b0IyH3H5DpE/maxresdefault.jpg" /></a>
  <br />
  Watch <a href="https://youtube.com/shorts/b0IyH3H5DpE">why Dex is more lightweight than Temporal</a>. Full walkthrough: <a href="https://youtu.be/fzl88JWt734">Dex vs Temporal, Ep. 1</a>. Code: <a href="https://github.com/superdurable/dex-vs-temporal-demo">dex-vs-temporal-demo</a>.
</p>

More short videos:

- [Why Temporal Workers run out of memory](https://youtube.com/shorts/qjeMoeRau7M)
- [How Dex Server works inside](https://youtube.com/shorts/xZtFv4mOS04)
- [The same process in Temporal and Dex code](https://youtube.com/shorts/_5LuwZcJhhc)

## No replay

<p align="center">
  <img width="860" alt="The same run on Temporal and on Dex. While the run sends its reply, you deploy new code that adds a step before the approval. Temporal replays the new code against the old history, hits a nondeterminism error, and the run is stuck until versioning is added. The Dex run continues from its current Step on the new code and completes, and new runs take the new step." src=".github/images/readme-no-replay.gif" />
</p>

Most durable execution engines recover a process by running your code again from the top, so your code must behave the same on every run. Dex saves each Step's result and continues from the next Step. Its structured model keeps the API small: fewer primitives, less code, and fewer bugs. Without [replay](https://docs.superdurable.io/intro/compared-to-temporal#the-main-difference-an-explicit-step-graph-not-replayed-code), Dex:

- eliminates non-determinism errors completely: a Step can read the clock, use random values, and call any library.
- supports long-running Flows without "continueAsNew". Dex can keep any history size and length as you want.
- needs no "sticky cache" in worker memory, so there is no memory pressure to plan for in production.

<p align="center">
  <a href="https://docs.superdurable.io/intro/compared-to-temporal"><img width="860" alt="Dex compared with Temporal. Code: ordinary code with no restrictions, against deterministic code and version branches. Run state data: 64 MB in a built-in key-value store, against about 1 MB with history and payload size limits. Run history size: no limit, against 50K events or 50 MB, after which a run needs Continue-As-New." src=".github/images/readme-dex-vs-temporal-table.png" /></a>
</p>

See the [full comparison](https://docs.superdurable.io/intro/compared-to-temporal).

## How to use

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/images/dex-system-dark.gif" />
    <img width="720" alt="Your application holds a Client and a Worker, both built with the Dex SDK. The Client calls Dex Server with startFlow and invokeRPC. Dex Server invokes Steps and RPCs on the Worker and persists Flow instances and their execution. dexcli runs Dex locally and manages Flows; Dex Web inspects and acts on Flows." src=".github/images/dex-system-light.gif" />
  </picture>
</p>

```bash
brew install superdurable/tap/dexcli   # macOS or Linux
dexcli dev                             # starts a local Dex Server and Dex Web, its web UI
```

Then follow the [Quick Start](https://docs.superdurable.io/quick-start), or let a coding agent build your first Flow with [Dex Skills](https://docs.superdurable.io/build-with-ai/dex-developer-skill).

### Durable agents

A common use of Dex is to make AI agents durable: model calls and tool calls are saved as Steps, and durable timers and retries carry a session through a killed instance or a service outage. Dex Web shows every Step's input and output, and time travel reruns a session from an earlier point.

Keep your agent framework (Claude Agent SDK, OpenAI Agents SDK, Pydantic AI, LangGraph, Vercel AI SDK, Mastra, and more) and start with the **[Agent Quick Start](https://docs.superdurable.io/agent-frameworks/quick-start)**.

### More of Dex

- **[Data native](https://docs.superdurable.io/concepts/primitives/attribute)**: No real process runs without data, so Dex has explicit primitives for it: Attributes and Streams. An agent can keep its whole LLM context, or thousands of messages, in Attributes as a key-value store. And use streams to deliver live output for long running steps.
- **[Connectors](https://github.com/superdurable/dex-connectors-library)**: Call products such as Stripe and Gmail through a growing library of more than 400 connectors, as ready-made Steps, Triggers, or agent tools.
- **[Visualizable](https://docs.superdurable.io/reference/web/flow-visualization)**: See any Go, Python, or TypeScript Flow written with [Dex Skills](https://docs.superdurable.io/build-with-ai/dex-developer-skill) as a graph: a JSON file describing it is uploaded to the server, and Dex Web draws it.

## Under the hood

The [engine](https://docs.superdurable.io/components/server#how-it-works) is written in Rust for performance and keeps RocksDB as a local cache:

- Every write goes to object storage first, in a **command log** batched to save PUT costs, and is then applied to RocksDB.
- Snapshots are uploaded in the background. After a crash, a standby or a restarted node loads the latest one and re-applies the log. A standby [takes over](https://docs.superdurable.io/reference/server/high-availability#lease) within 11 seconds by default.
- The SDKs cache large Attribute values on local disk to cut network transfer.

## SDKs

```bash
pip install dex-python-sdk                          # Python
go get github.com/superdurable/dex/sdk-go@latest    # Go
npm install @superdurable/dex                       # TypeScript
cargo add dex-sdk                                   # Rust
```

Java: `io.superdurable:dex-sdk` on [Maven Central](https://central.sonatype.com/artifact/io.superdurable/dex-sdk).

## Documentation

[Quick Start](https://docs.superdurable.io/quick-start) · [Durable Agents](https://docs.superdurable.io/agent-frameworks) · [Run Dex](https://docs.superdurable.io/components) · [Concepts](https://docs.superdurable.io/concepts) · [Design Patterns](https://docs.superdurable.io/design-patterns) · [Evaluate Dex](https://docs.superdurable.io/evaluate) · [Developer Reference](https://docs.superdurable.io/reference) · [简体中文](https://docs.superdurable.io/zh-Hans/)

## Community

- [Discord](https://discord.gg/V9cMHXts98)
- **WeChat group**: add **prclqz** (Long) or **MUJIzz** (Zane), and we will invite you.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) to build and test. Contributors sign the [CLA](.github/CLA.md).

<details>
<summary>Repository layout</summary>

| Path | Contents |
| --- | --- |
| [server-zd/](server-zd/) | Rust Dex Server |
| [server-zd/integ/](server-zd/integ/) | Go integration suite for the server-zd binary |
| [web/](web/) | Dex Web console, shared Flow renderer, and `dex-web` binary |
| [cli/](cli/) | `dexcli` local development environment |
| [protos/](protos/) | Protobuf IDL and codec server |
| [s3local/](s3local/) | Local S3-compatible object store for testing |
| [blob-cache-go/](blob-cache-go/) | Shared Go disk blob cache |
| [benchmark/](benchmark/) | Performance benchmarks |
| [agents/](agents/) | Adapters for agent frameworks |
| [sdk-go/](sdk-go/), [sdk-java/](sdk-java/), [sdk-python/](sdk-python/), [sdk-typescript/](sdk-typescript/), [sdk-rust/](sdk-rust/) | Application SDKs |
| [examples/](examples/), [docs/](docs/), [skills/](skills/) | Runnable examples, product docs, and AI skills |

</details>

## License

Dex is source-available under the Sustainable Use License 1.0. See the [licensing guide](docs/legal/LICENSING.md) and [legacy notices](docs/legal/LEGACY_NOTICES.md).
