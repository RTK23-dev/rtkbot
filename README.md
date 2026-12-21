# RTK Radio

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

Keep the limit at 2 on a resource-constrained host until actual memory and network measurements show that more voice connections are affordable. It includes the automatic home session.

## Playing music in other servers

1. Join a voice channel in another server where the bot is installed.
2. Run `/join`, or choose a channel explicitly with `/join channel:<voice channel>`.
3. Use `/status` to check whether Discord voice is ready and `/nowplaying` to see the track.

Each server has its own position and player. The home server continues playing when another server joins, pauses, skips, or leaves. Each new music session starts at the beginning of the playlist. A repeated /join to the same channel doesn't create a second connection; if manually paused, use /resume.

Use `/idle` to connect without audio (or stop audio in an existing session without leaving). Use `/leave` to release that server's slot. Commands only affect the current server, except `/reload`, whose shared playlist refresh applies to all sessions, and unrestricted operator `/eval`.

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

## Commands

| Command | Behavior |
| --- | --- |
| `/join [channel]` | Play in the selected/current voice channel; home fallback in the home server |
| `/idle [channel]` | Join or stay in voice without music |
| `/leave` | Stop and disconnect from this server; cancel pending reconnects |
| `/pause`, `/resume` | Pause/resume this server |
| `/skip` | Advance this server's playlist |
| `/nowplaying` | Show this server's current track |
| `/playlist [page]` | Browse the shared playlist (10 tracks per page) |
| `/reload` | Rescan the local music folder for all servers |
| `/status` | Voice and playback in this guild; total session count, RSS, heap, uptime |
| `/send channel:<channel> message:<text>` | Send a text message without automatic pings |
| `/help` | Show available controls |
| `/eval code:<JavaScript>` | Unrestricted trusted-operator debugging |

Commands are registered globally, regardless of whether the home voice channel is accessible, and may take time to propagate. Only the two IDs hard-coded in `commands.js` can execute them. Replies are private. All commands are guild-only. Server administrator permissions do not bypass the ID check.

**Security:** /eval deliberately runs unrestricted JavaScript in the bot process. Both authorized IDs have complete access, including to the environment and token. It is not a sandbox; do not authorize untrusted users. `player` and `connection` refer to the current guild and may be undefined when inactive. `sessions` exposes the session manager. Default allowed mentions are suppressed, and direct bot-mention personality replies use global and per-user cooldowns.

## Reliability and resource limits

- One self-deafened voice connection per managed guild. Idle sessions do not allocate an audio player.
- A shared list of track metadata, separate small streams for music sessions, no full audio files held in memory, no transcoding or inline volume processing.
- No periodic playback polling; voice and audio events drive state changes.
- Normal Signalling and Connecting states get up to 45 seconds to become ready. Transient failures use bounded exponential backoff (10–60 seconds, up to four retries). Repeated rapid disconnect/signalling transitions stop the affected session rather than rejoin indefinitely; /join explicitly starts it again.
- A Discord 4014 disconnect gets a short opportunity for natural recovery, not an automatic forced rejoin. Moderator removal, deleted channels, server removal, /leave and shutdown clean up state and pending timers.
- Broken streams are skipped with a delay. If every track fails consecutively, playback stops until /reload, /skip or /join rather than repeatedly hammering disk.
- Message and reaction history caches are disabled; guild member caches are limited while retaining the bot member and voice-state caches.
- Embeds are generated on demand, and mention cooldowns are bounded in memory.

## Hosting and validation

Run **one bot process** for the token. Keep the default session limit. The V8 old-generation heap cap is 128 MB, but process RSS and container usage are higher due to native buffers and runtime overhead. On a 256 MB host, monitor /status and the hosting panel. More simultaneous audio streams increase outbound voice traffic, native encryption and memory use.

A constant 64 kbps audio stream sends roughly 691 MB of audio payload in 24 hours; two would send roughly 1.38 GB, before voice protocol overhead. Actual variable-bitrate audio and host measurements differ. Idle voice still has network/connection overhead. The bot cannot reliably measure FadeHost's daily network quota; check the hosting panel before raising the limit.

Run `npm run check` and `npm test` before deployments. Automated tests cover command scope, channel targeting, playlist validation/order, session independence, limits, state timeouts, reconnect protection, audio errors, reload, shutdown, and mode switching. They use simulated voice connections rather than a live Discord account.
