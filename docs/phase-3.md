# Phase 3 — Playback controls and observability (v1.3.0)

## Goal

Build on the existing resource-capped multi-server voice architecture, preserving the
automatic home station, sequential looping, owner/operator allowlist, voice
recovery safeguards, and four existing audio files.

## Scope and acceptance criteria

1. **Playback controls:** /play accepts a local song by autocomplete, playlist
   number, or exact title; /replay restarts the current song. Neither opens a new
   voice connection; use /join first. A chosen song becomes the sequential
   playlist cursor; queue interruptions resume the default sequence afterward.
2. **Per-server queue:** /queue add, list, remove, clear. Up to 10 upcoming
   requests per server, consumed before the next sequential item. No impact
   on another server. Removed files are pruned on /reload. /idle, /leave and
   restart discard that server's temporary queue; no persistence required.
3. **Polished embeds:** show elapsed playback and approximate track duration if
   a standard single-stream Ogg Opus end page is available. Display durations in
   playlist and queue; never scan or decode entire audio files for progress.
4. **Diagnostics:** /sessions lists active voice sessions; /status shows retry
   counts, audio failures, voice ping when available, and the last reason an
   inactive session ended. Keep at most 20 end summaries, in memory.
5. **Reliability:** retain the two-session default and existing timeout/backoff
   behavior. Track distinct failed files so repeated entries in a queue cannot
   incorrectly trip the all-tracks-failed circuit breaker. Validate commands
   and autocomplete against the existing authorized IDs.

## Constraints

No added packages, database, external streaming, online song lookup, background
polling, or additional voice connections. Keep default sequential playback
and the original music files unchanged. State is intentionally ephemeral; a
host restart starts the home playlist normally, without auto-joining other guilds.

## Verification

Run syntax checks, existing regression tests and new queue, selection, metadata,
authorization and diagnostics tests. Smoke-test bounded Ogg metadata reads
with a real locally generated Opus file if available. Commit only after local
validation, then verify GitHub Actions. Live Discord playback and resource usage
must be checked on the host after deploy.
