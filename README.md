# RTK Radio

Version 1.3.1 · [Phase 3 development plan](docs/phase-3.md)

Lightweight Discord music bot. It streams local Ogg Opus tracks in filename order, loops the playlist, and can play independently in more than one server.

## Setup and deployment

- Node.js **22.12.0 or newer**.
- Install dependencies with `npm ci` (a lockfile is included).
- Set `BOT_TOKEN` in FadeHost; never commit your token.
- Start with `npm start`.
- Invite the bot to each server using the `bot` and `applications.commands` OAuth scopes.
- Grant the bot View Channel, Connect and Speak in the voice channels it should play in. The operators also need permission to use application commands in the server. Regular voice channels are supported; stage channels are not.

The bot automatically starts music in the original home channel on startup if it has access and the playlist is valid. No other servers auto-join after a restart.

| Environment variable | Default | Purpose |
| --- | --- | --- |
| `BOT_TOKEN` | Required | Discord bot token |
| `VOICE_CHANNEL_ID` | `1460296255094919318` | Home voice channel |
| `MAX_VOICE_SESSIONS` | `2` | Total active or connecting music/idle sessions (1–10) |
| `ACCESS_FILE` | `data/access.json` beside the bot code | Optional persistent permissions file path |

Keep the limit at 2 on a resource-constrained host until actual memory and network measurements show that more voice connections are affordable. It includes the automatic home session.

## Playing music in other servers

1. Join a voice channel in another server where the bot is installed.
2. Run `/join`, or choose a channel explicitly with `/join channel:<voice channel>`.
3. Use `/status` to check whether Discord voice is ready and `/nowplaying` to see the track.

Each server has its own position and player. The home server continues playing when another server joins, pauses, skips, or leaves. Each new music session starts at the beginning of the playlist. A repeated /join to the same channel doesn't create a second connection; if manually paused, use /resume.

Use `/idle` to connect without audio (or stop audio in an existing session without leaving). Use `/leave` to release that server's slot. Commands only affect the current server, except `/reload` (shared playlist refresh), `/sessions` (private overview), and unrestricted operator `/eval`.

## Playlist

Files are discovered from the top level of `music/`. The current filename order is:

1. `01 - A Thousand Years.ogg`
2. `02 - AUR - Tu Hai Kahan.ogg`
3. `03 - Maroon 5 - Memories.ogg`
4. `04 - Justin Bieber - Lifetime.ogg`

The bot validates each file's Ogg Opus identification header on startup and /reload. Bad headers are skipped. It sorts numerically and case-insensitively, plays sequentially, and repeats from the first track after the last. Track names in embeds omit numbering and extensions.

Add or remove numbered `.ogg` files in GitHub and redeploy so they exist in the container. `/reload` rescans only the local folder; it does not fetch GitHub files. Current open streams are allowed to finish, and each server independently determines the next track by its filename in the refreshed playlist.

To convert your own audio before upload:

```bash
ffmpeg -i input.mp3 -vn -c:a libopus -b:a 64k -ac 2 -ar 48000 -application audio music/05-song.ogg
```

There is **no FFmpeg or Opus encoder required at runtime**. Keep standard 20 ms Opus frames; the bot sends the existing packets directly.

## Song selection and temporary queue

- Run `/join` first. Then `/play track:<song>` lets you choose a local song from autocomplete, enter its playlist number, or type its exact displayed name. It replaces the current track without creating another connection. If voice is still connecting, it waits for readiness.
- `/replay` restarts the current track from the beginning, including a queued track, without changing the sequential position or queue.
- `/queue add track:<song>`, `/queue list`, `/queue remove position:<number>` and `/queue clear` manage up to 10 upcoming requests per server. Queued tracks play in first-in-first-out order before the normal playlist resumes. For example, if song 1 is playing and you queue song 4, the order becomes 1 → 4 → 2 → 3 → 4 → 1. A direct /play instead sets the normal playlist position to the chosen song.
- /skip advances to the next queued song (when present), otherwise the next sequential song. /reload removes missing tracks from queues. /idle, /leave and a process restart discard the temporary queue.
- /nowplaying includes elapsed time, approximate duration and the next track. Durations are estimated from the Opus identification header and matching final Ogg page with at most two bounded reads per file; files with no suitable final page display an unknown duration. Progress updates only when the command is invoked.

## Commands

| Command | Behavior |
| --- | --- |
| `/join [channel]` | Play in the selected/current voice channel; home fallback in the home server |
| `/idle [channel]` | Join or stay in voice without music |
| `/leave` | Stop and disconnect from this server; cancel pending reconnects |
| `/pause`, `/resume` | Pause/resume this server |
| `/skip` | Advance this server's playlist or queued requests |
| `/play track:<song>` | Select a local song immediately (requires /join) |
| `/replay` | Restart the current playlist track |
| `/queue add/list/remove/clear` | Manage up to 10 upcoming song requests per server |
| `/nowplaying` | Show this server's current track |
| `/playlist [page]` | Browse the shared playlist (10 tracks per page) |
| `/reload` | Rescan the local music folder for all servers |
| `/status` | Voice, playback, latency, retry/audio error counts and last disconnect reason; shared RSS, heap, uptime |
| `/sessions` | List all active music and idle sessions without another connection |
| `/send channel:<channel> message:<text>` | Send a text message without automatic pings |
| `/help` | Show available controls publicly |
| `/access grant/revoke/list` | Manage delegated permissions in this server (private operator tools) |
| `/eval code:<JavaScript>` | Unrestricted trusted-operator debugging |

Commands are registered globally, regardless of whether the home voice channel is accessible, and may take time to propagate. All commands are guild-only. Command names may be listed by Discord for everyone, but authorization is enforced before command execution and autocomplete.

## Public commands and delegated permissions

The two trusted operator IDs configured in `access.js` retain full access (including /access). Other users have public read-only access by default. Server administrator permissions do not bypass this policy.

| Category | Commands | Who can execute | Response visibility |
| --- | --- | --- | --- |
| Public information | /help, /nowplaying, /playlist, /queue list | Everyone in the server | Public channel |
| Playback | /play, /replay, /skip, /pause, /resume | Operators or members granted playback | Public channel |
| Queue | /queue add, /queue remove, /queue clear | Operators or members granted queue | Public channel |
| Voice | /join, /idle, /leave | Operators or members granted voice | Public channel |
| Private operator | /access, /status, /sessions, /reload, /send, /eval | Trusted operators only; never delegable | Ephemeral (private) |

Unauthorized attempts and public command cooldown notices receive private replies. Raw unexpected errors are not displayed publicly. Non-operators have a three-second per-user and one-second per-server public command cooldown; the cooldown cache is bounded.

To delegate command access in the **current server**:

- `/access grant user:@member category:playback` — allow playback control.
- `/access grant user:@member category:queue` — allow changing the queue.
- `/access grant user:@member category:voice` — allow joining, idle and leaving voice.
- `/access list` — privately list granted users and their categories, including IDs.
- `/access revoke category:playback user:@member` — remove a single category.
- `/access revoke category:all user:@member` — remove all delegated access, or supply `user_id` instead of `user` to revoke someone who left.

Delegated music controls require the member to be in the bot's voice channel. A member with the voice category may start a session in their own channel, but cannot move an existing session from another channel. Operators remain exempt. A playback grant does not grant queue or voice access; choose each category separately. Grant changes take effect immediately and only in the server where /access is used.

Grants are saved atomically to a bounded local JSON file (50 members per server, 200 across the bot), without a database or a background process. The file is ignored by Git and contains only server IDs, member IDs and categories. It survives restarts when the host keeps that file. Some hosts replace the deployment directory on redeploy; use `ACCESS_FILE` with a persistent writable path if available. If the file is absent, delegation starts empty; if corrupt/unreadable, delegated access fails closed but trusted operators and public information commands remain available. A failed save does not change active permissions.

**Security:** /eval deliberately runs unrestricted JavaScript in the bot process. Both trusted operator IDs have complete access, including to the environment and token. Delegated members can never receive /eval access. It is not a sandbox; do not authorize untrusted users. `player` and `connection` refer to the current guild and may be undefined when inactive. `sessions` exposes the session manager. Default allowed mentions are suppressed, and direct bot-mention personality replies use global and per-user cooldowns.

## Reliability and resource limits

- One self-deafened voice connection per managed guild. Idle sessions do not allocate an audio player.
- A shared list of track metadata, separate small streams for music sessions, no full audio files held in memory, no transcoding or inline volume processing.
- No periodic playback polling; voice and audio events drive state changes.
- Normal Signalling and Connecting states get up to 45 seconds to become ready. Transient failures use bounded exponential backoff (10–60 seconds, up to four retries). Repeated rapid disconnect/signalling transitions stop the affected session rather than rejoin indefinitely; /join explicitly starts it again.
- A Discord 4014 disconnect gets a short opportunity for natural recovery, not an automatic forced rejoin. Moderator removal, deleted channels, server removal, /leave and shutdown clean up state and pending timers.
- Broken streams are skipped with a delay. If every distinct playlist track fails since the last successful playback, playback stops until /reload, /skip, /play or /join rather than repeatedly hammering disk. Duplicate queued requests do not count as different failed tracks.
- Message and reaction history caches are disabled; guild member caches are limited while retaining the bot member and voice-state caches.
- Embeds are generated on demand, track metadata reads are bounded, queues are capped at 10 names per active guild, and mention cooldowns are bounded in memory. /status retains at most 20 recent session-end summaries; queues and diagnostic history are not persisted.

## Hosting and validation

Run **one bot process** for the token. Keep the default session limit. The V8 old-generation heap cap is 128 MB, but process RSS and container usage are higher due to native buffers and runtime overhead. On a 256 MB host, monitor /status and the hosting panel. More simultaneous audio streams increase outbound voice traffic, native encryption and memory use.

A constant 64 kbps audio stream sends roughly 691 MB of audio payload in 24 hours; two would send roughly 1.38 GB, before voice protocol overhead. Actual variable-bitrate audio and host measurements differ. Idle voice still has network/connection overhead. The bot cannot reliably measure FadeHost's daily network quota; check the hosting panel before raising the limit.

Run `npm run check` and `npm test` before deployments. Automated tests cover command scope, channel targeting, playlist validation/order, session independence, limits, state timeouts, reconnect protection, audio errors, reload, shutdown, mode switching, queue priority and cleanup, song selection, autocomplete permissions, delegated server/category isolation, private/public response flags, durable grant/revoke, Ogg timing metadata, and embed size. They use simulated voice connections rather than a live Discord account.
