# Security Policy

## Scope & Threat Model

Folio is a **local-first** application designed to run on loopback (`127.0.0.1`) for a single local user:

- The local HTTP/WebSocket server enforces loopback binding, `Host` and `Origin` allowlists, `SameSite=Strict` `HttpOnly` session cookies, and workspace `realpath` confinement.
- Untrusted workspaces do not auto-start AI backends or load workspace `.folio/settings.yml` until explicitly trusted by the user.
- Tier-1 declarative plugins contain presets/config only; Tier-2 local code plugins run in-process with local privileges and require explicit user trust acknowledgement before activation.
- On Linux, Folio supports optional `bwrap` read-only workspace isolation for agent drivers when `/usr/bin/bwrap` is available.

## Reporting a Vulnerability

Please **do not** report security vulnerabilities through public GitHub issues.

Instead, report them privately via **GitHub Private Vulnerability Reporting** (`Security` → `Advisories` → `Report a vulnerability`) on the repository:
`https://github.com/Snow-in-Dublin/folio/security/advisories/new`

Please include:
- A clear description of the vulnerability and the affected component(s)
- Step-by-step reproduction instructions or a minimal proof of concept
- Expected impact and any suggested remediation

We will acknowledge receipt and follow up as soon as possible.
