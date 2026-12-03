# The application's own UI

Load this reference when the user wants their own UI. The UI calls only the
application API, never Dex.

## Build the UI

### 1. Resolve material interaction choices

A clear implementation request authorizes its stated pages, fields, and
behavior; implement them directly. Use the static checkpoint below only when
a consequential interaction choice is still open, and ask only about that
choice: the page set, navigation, fields, or actions.

The checkpoint is a low-fidelity static wireframe in the application's
frontend, by default a React and Vite application in its own directory. It
shows the role entry pages; the list, detail, create, action, and completion
pages; and each page's labels, inputs, buttons, and placeholder regions:

- static markup only: no hooks, state, API or client calls, storage, timers,
  mocks, or provider behavior;
- no images, icons, animation, branding, or decorative effects; minimal
  neutral CSS;
- inert inputs and buttons; ordinary links between directly openable page
  URLs;
- no loading, validation, success, failure, or recovery states yet.

Run only the frontend dev server on a stable port and check that every page
URL renders. Give the user each page's name, purpose, and URL. Do not ask
about colors, typography, imagery, responsiveness, or dynamic states.

### 2. Contract and backend design

Design the contract with the rules in
[backend implementation](backend-implementation.md#application-api-contract),
and map every approved UI action to an operation in it. Implement and verify
the Flows and chosen Connectors before dynamic frontend work.

### 3. Integration and durable verification

Replace the wireframe's inert controls with generated client calls. Add the
confirmed loading, validation, empty, success, failure, retry, recovery, and
terminal behavior. The browser never imports a Dex client. Missing private
credentials defer real execution, not source implementation.

Exercise every state, wait, RPC, retry, Worker replacement, and provider
effect through the real APIs on a local `dexcli dev` stack. Use no component
mocks, intercepted responses, fake providers, or mock APIs. Record a coverage
gap for any case you cannot run.

UI controls never grant permission: a permission selector only filters work.
Enforce the identity-to-permission mapping, and keep credentials and provider
secrets, on the server.

### 4. Visual polish

Add imagery, custom icons, branding, animation, refined typography,
decorative styling, and responsive tuning only after the real end-to-end
journey passes. Then rerun the journey, accessibility checks, and the
production build.
