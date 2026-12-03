# Managed Dex App

A **Managed Dex App** is a Dex application that Dex Cloud imports from the
user's GitHub repository, builds, and runs (web server and Worker) in Live
and an optional Preview. Dex Cloud's **Runs** tab opens Dex Web on that
deployment.

The [Dex app manifest and repository layout](https://docs.superdurable.io/reference/dex-app/manifest)
reference has every exact field, limit, and finding code. Read it for every
exact value.

## When to choose it

Choose it when the user wants Dex Cloud to build and run the application
and its Workers from GitHub; otherwise use the normal local stages. Record
the answer. A Managed Dex App keeps discovery, Flow design, and the product
constraints. Implement the TypeScript shape with the
[TypeScript SDK references](typescript/typescript.md), and follow the
example's `AGENTS.md` for the Flow shapes its check accepts. Connectors work
on every profile; use the connector packages of the application's language.

## Supported stacks

| Application | `kind` | `stack` | Build profile |
| --- | --- | --- | --- |
| Go process app | `process` | `go` | `go-react-v1` |
| TypeScript process app | `process` | `typescript` | `node-ts-v1` |
| TypeScript Dex Agents agent app | `agent` | `pi` | `node-ts-v1` |

The import refuses anything else. The
[template manifest](https://docs.superdurable.io/reference/dex-app/manifest#template-manifest)
reference keeps the current list.

The backend is TypeScript unless the user asks for a Go Managed Dex App;
then take its file list from the reference. Python, Java, and Rust are not
managed stacks: say so and offer TypeScript, Go, or a local application.

## Start from the example

Start from the public example repository
`superdurable-apps/cloud-dex-app-example`, the `typescript-greeting` process
(a page and an HTTP API start a Flow that writes and saves a greeting). Copy
its files and layout, then replace the greeting Flow, API, page, and tests
with the first business feature. Do not invent a layout.

- Keep its base files as they are: the entry point, the Dex client and
  Worker wiring, the HTTP server, and the API test harness. They implement
  the runtime contract (S6).
- Follow the example's `AGENTS.md` for where each feature file goes. Keep one
  Flow per source file.

## Repository rules S1 to S8

Each link has the exact fields and limits.

- **S1, template manifest.** The root `.dex/template.json` is a JSON object
  with `"schemaVersion": 1`. It names a build profile, `kind`, and `stack`
  that agree. Its `openapiSpec` is `openapi/openapi.yaml` and its
  `agentInstructions` is `AGENTS.md`, and both files exist. Its `commands`
  declare `bootstrap`, `checkStatic`, and `testApplication`, each written as
  `make <target>`.
  [S1](https://docs.superdurable.io/reference/dex-app/manifest#s1)
- **S2, deployment manifest.** The root `dex-app.yaml` starts with
  `schemaVersion: dex.superdurable.io/dex-app/v1`. It declares `application`
  (port, health path, and the environment variables the user configures; see
  Alternative settings), one `flowDefinitions` entry per Flow source file,
  and `connectors`, which is `[]` when the application uses none. Each Flow
  source is a committed file outside `node_modules`. A field the reference
  does not list is an error.
  [S2](https://docs.superdurable.io/reference/dex-app/manifest#s2)
- **S3, build profile files.** The repository holds every file its build
  profile needs, and each Flow source has a suffix that profile accepts; for
  TypeScript, `package.json` with a `build` script and `main`, and
  `package-lock.json`. No Dockerfile is needed.
  [S3](https://docs.superdurable.io/reference/dex-app/manifest#s3)
- **S4, make targets.** The root `Makefile` itself defines every target the
  template manifest names; a target only an included file defines counts as
  missing.
  [S4](https://docs.superdurable.io/reference/dex-app/manifest#s4)
- **S5, application tests.** `make test-app` runs the API tests against a
  Dex Server that exists only for that run, with the connectors' mock
  packages.
  [S5](https://docs.superdurable.io/reference/dex-app/manifest#s5)
- **S6, runtime contract.** One build runs in two modes chosen by its first
  argument. `web` serves the application and its health path on the port in
  `PORT`. `worker` runs the Worker and answers `GET /readyz` once its slots
  are registered. Both read the runtime settings file Dex Cloud provides,
  write only under `/tmp`, and stop cleanly on SIGTERM; the Worker drains its
  running tasks first. Dex Cloud publishes the Flow definitions, so the
  Worker uploads none.
  [S6](https://docs.superdurable.io/reference/dex-app/manifest#s6)
- **S7, connector mocks stay in tests.** Only test code imports a connector
  mock package.
  [S7](https://docs.superdurable.io/reference/dex-app/manifest#s7)
- **S8, repository shape.** An active, unarchived repository of the user's
  own (not one Dex Cloud created), in at most one project, whose complete
  tree GitHub returns. Its default branch is `main` with a commit. Only
  regular files: no submodules, symbolic links, or secret files such as
  `.env`, a private SSH key, or `*.pem`. Within the file and size limits.
  [S8](https://docs.superdurable.io/reference/dex-app/manifest#s8)

S1 and S6 always need a web server, `openapi/openapi.yaml`, and `AGENTS.md`,
even when the application has no UI of its own and no other caller,
whatever UI the user chose.

## Strict YAML in dex-app.yaml

`dex-app.yaml` must read the same in YAML 1.1 and YAML 1.2:

- One document with a mapping root and string keys, each key once.
- No anchors, aliases, merge keys, or tags.
- Quote every string value that could read as something else: release
  numbers, empty strings, `yes`, `no`, `on`, `off`, numbers with a leading
  zero, dates, and times.

## Alternative settings

Declare in `application.environment` every variable the user configures,
except the ones the platform sets, such as `PORT`; the
[`application.environment`](https://docs.superdurable.io/reference/dex-app/manifest#application-environment)
reference lists the reserved names. For each variable:

| The application needs | Declare |
| --- | --- |
| This variable in every deployment | The variable as required |
| One of several alternative sets of variables, such as a model API key or a bring-your-own endpoint | Every variable of every set as optional, plus one `application.requiredOneOf` entry that lists the sets |
| This variable only for an optional feature | The variable as optional, and no `requiredOneOf` |

A `requiredOneOf` entry lists the alternative sets as `groups`, each a list
of variable names that must all be set, with an optional `label`; it is met
when one group is fully set. In the code, read the groups in a fixed order
and use the first one that is fully set.

```yaml
application:
  port: 8080
  healthPath: /api/health
  environment:
    - {name: ANTHROPIC_API_KEY, secret: true, minLength: 1}
    - {name: OPENAI_BASE_URL, minLength: 1}
    - {name: OPENAI_API_KEY, secret: true, minLength: 1}
  requiredOneOf:
    - label: Model
      groups:
        - [ANTHROPIC_API_KEY]
        - [OPENAI_BASE_URL, OPENAI_API_KEY]
```

The [`application.requiredOneOf`](https://docs.superdurable.io/reference/dex-app/manifest#application-required-one-of)
reference has the field rules and limits.

## Check before handoff

Use only the example repository's own `Makefile` targets. They need Node.js,
Go, Python 3, `dexcli`, and `dex-server-zd`.

1. `make bootstrap` restores npm dependencies and the Go module of the
   manifest decoder in `tools/appmanifest`.
2. `make check-static` renders and checks every Flow as strict FDG 2.0,
   type-checks, builds, and reads `dex-app.yaml` with the import's own
   decoder.
3. `make test-app` runs the API tests on a real Dex engine. Locally, set
   `DEX_SERVER_ZD_BINARY` to a `dex-server-zd` binary; the tests fail
   without it.

Report each result separately. A passing `check-static` is source readiness,
not a passing import or a running Live deployment.

## Import, Preview, and Live

Import and **Publish to Live** are the user's steps in Dex Cloud. Prepare
the repository, push it to GitHub, and hand off these steps:

1. A Teamspace admin who owns the GitHub organization, or the personal
   account itself, installs the **SuperDurable Dex Cloud** GitHub App with
   access to the repository under **Connections** and chooses **Connect
   GitHub**.
2. A Teamspace member chooses **Import project**, picks the repository or
   types `owner/name`, and chooses **Check repository**. The check reads
   `main`; when it passes, the member chooses **Create project**. The import
   leaves the repository unchanged.
3. Complete **Setup** (connections and environment values). A builder or
   owner of the project then chooses **Publish**, a version (a commit of
   `main`), and **Publish to Live**.
4. Preview is optional: it runs a version on data separate from Live.

## Read a refused import

Each finding names the location, the problem, and the fix, and its finding
code is an anchor on the manifest reference page, such as
`#flow_source_missing`. Fix the repository, push to `main`, and check again.
When the check cannot read the repository, give the SuperDurable Dex Cloud
GitHub App access to it.
