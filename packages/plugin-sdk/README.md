# @folio/plugin-sdk

Manifest schema, permission types, and server/web plugin context contracts for Folio local plugins.

Folio uses an explicit two-tier trust model (no fake JS sandbox claims):

1. **Declarative plugins (`kind: "declarative"`)**: Pure JSON/Markdown presets and assets without executable entries or runtime permissions.
2. **Local trusted code plugins (`kind: "code"`)**: Installed and explicitly approved by the user; opening a workspace folder never auto-executes code inside it.

For the full manifest format, permission reference, CSP rules, and lifecycle API, see [docs/plugin-development.md](../../docs/plugin-development.md).
