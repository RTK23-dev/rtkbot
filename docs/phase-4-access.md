# Phase 4 foundation — command access (v1.3.1)

## Features

- Public informational commands and public replies for permitted music controls.
- Private responses and fixed-ID authorization for operator tools.
- Per-server delegated playback, queue and voice categories via /access.
- Immediate grant/revoke, local atomic JSON persistence, explicit bounded limits.
- Same-voice-channel requirement for delegated controls, including autocomplete.
- In-memory public command cooldowns; recheck authorization after acknowledgement.
- Tests for all registered command policies, visibility, persistence, corruption,
  server and category isolation, operator privileges and voice restrictions.

The two existing trusted operators retain full access and can manage grants.
No database, new runtime dependency, background timer, extra voice connection,
or audio changes. A host that replaces its working directory on deployment
requires a persistent ACCESS_FILE path to retain grants. The rest of the proposed
Phase 4 player controller and health features are intentionally separate.
