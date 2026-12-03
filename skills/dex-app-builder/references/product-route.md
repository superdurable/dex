# Product route

## Language

An existing application keeps its language. Otherwise use the user's
language, or TypeScript; say once that another language is fine.

## Topics

| Topic | Reference | Read when |
| --- | --- | --- |
| FDG: start input, Step groups, explanations, Summary, Display, Actions | [FDG authoring](fdg-authoring.md) | Dex Web renders the Flow |
| Managed Dex App: repository rules, checks, import, and Live for Dex Cloud | [Managed Dex App](managed-dex-app.md) | The application targets Dex Cloud |

The UI and Connectors are optional; ask once about each. Most products need
their own UI; never default to Dex Web alone. Load these only for the options
the user chose:

| The user wants | Reference |
| --- | --- |
| Their own UI, which most products need | It calls only the application API; the browser never imports a Dex client |
| Dex Web for operations and management, alone or with their own UI | [Dex Web](dex-web-v2.md) |
| A released Connector for an external system | [Connector architecture](connector-architecture.md) |
