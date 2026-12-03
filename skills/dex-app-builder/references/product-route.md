# Product route

## Language

An existing application keeps its language. Otherwise use the user's
language, or TypeScript.

## Topics

The UI and Connectors are optional; ask once about each. Never default to
Dex Web alone. Load these only for the options the user chose:

| The user wants | Reference |
| --- | --- |
| Their own UI, which most products need | It calls only the application API; the browser never imports a Dex client |
| Dex Web for operations and management, alone or with their own UI | [Dex Web](dex-web-v2.md) |
| A released Connector for an external system | [Connector architecture](connector-architecture.md) |
| Dex Cloud to build and run the application from GitHub | [Managed Dex App](managed-dex-app.md) |
