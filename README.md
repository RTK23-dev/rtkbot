# Discord Music Bot

A lightweight Discord bot that automatically plays every valid Ogg Opus file in `music/` as a continuous sequential playlist.

## Requirements

- Node.js 22.12 or newer
- A Discord bot with **View Channel**, **Connect**, and **Speak** permissions in the target voice channel
- One or more genuine Ogg Opus audio files in the `music/` folder

## Setup

1. Add your Discord bot token as the `BOT_TOKEN` environment variable in FadeHost.
2. Add one or more Ogg Opus `.ogg` files to the repository's `music/` folder.
3. Deploy the repository and install dependencies with `npm install`.
4. Start the bot with `npm start`.

The target voice channel is configured in `index.js`. Invite the bot using both OAuth scopes: `bot` and `applications.commands`.

## Playlist behavior

- At startup, the bot scans the top level of `music/` for files ending in `.ogg`.
- It validates each file's Ogg Opus identification header. Invalid files are skipped and logged; they do not prevent valid tracks from playing.
- Tracks play sequentially in filename order (case-insensitive, with numeric sorting).
- After the final track, playback wraps to the first track and repeats the entire playlist.
- The bot streams the existing Opus audio directly; it does not run FFmpeg or re-encode tracks.
- Add or remove tracks in the repository's `music/` folder and redeploy so the files are present in the running container. Then use `/reload` to rescan without restarting. `/reload` cannot fetch new files from GitHub by itself. Files in nested subfolders are not scanned.

Use descriptive numbered filenames if you want a specific order, for example:

```text
music/
  01-intro.ogg
  02-song.ogg
  03-outro.ogg
```

To convert an audio file on your own computer:

```bash
ffmpeg -i input.mp3 -vn -c:a libopus -b:a 96k -ac 2 -ar 48000 -application audio music/01-song.ogg
```

Conversion is a preparation step on your own computer; FFmpeg is not required on FadeHost. Lower-bitrate source files generally use less voice bandwidth, but the bot does not change a track's bitrate during playback.

## Commands

- `/status` — show voice/player state, current track, playlist counts, process memory, and uptime.
- `/nowplaying` — show the current track and playlist position.
- `/playlist page:<number>` — browse 10 tracks per page and highlight the current track.
- `/help` — show a compact embed of the available commands.
- `/join` — connect to the configured channel and start or resume the playlist.
- `/leave` — stop playback and disconnect.
- `/reload` — rescan `music/` without restarting; the current open stream is allowed to finish.
- `/skip` — skip the current track and advance to the next one.
- `/pause` and `/resume` — pause or resume the current track without restarting it.
- `/send channel:<channel> message:<text>` — send a message to a text channel in the current server. Mentions are suppressed to prevent accidental pings.
- `/idle` — join the voice channel you're currently in and stay connected without playing audio. Use this in servers other than the dedicated music server.

Read-only and playback command replies use compact Discord embeds. Embeds are generated on demand, with no polling, image downloads, dashboard, database, or additional runtime dependencies.
- `/eval code:<JavaScript>` — execute JavaScript in the running bot process for debugging.

Commands are registered globally and appear in servers where the bot is installed with both the `bot` and `applications.commands` OAuth scopes. Global command updates can take time to propagate. **Every command is restricted to the two Discord user IDs listed in `AUTHORIZED_USER_IDS` in `index.js`.** Other users receive a private denial, even if they have server administrator permissions. The bot also replies to direct mentions with randomized status/personality messages; per-user and global cooldowns suppress repeated pings. The `/eval` command runs code with access to the bot process and environment; only use it yourself and never share its output if it contains private data. The bot joins its dedicated music channel automatically on startup and stays connected while playback is idle. `/join` reports clearly when the player is already paused; use `/resume` to continue. It reconnects after an unexpected voice disconnect, using a capped backoff after repeated failures.

## Resource guidance

- `/status` reports process RSS, V8 heap usage, and process uptime. These are process measurements, not the hosting panel's total container memory.
- The bot cannot reliably measure FadeHost's daily network quota from inside Discord. Check the FadeHost panel for actual network usage.
- The bot does not transcode or change bitrate. If network usage is too high, prepare lower-bitrate Opus files on your own computer before uploading them. Try 64 kbps stereo as a quality/traffic starting point, then listen and measure the host's actual traffic.
- A rough audio-payload estimate is bitrate (bits/second) × playback seconds ÷ 8. Real network usage is higher due to voice protocol and transport overhead.
- Keep a single bot process. Do not run duplicate deployments against the same token and voice channel.
- Embeds are created only when a command is used, so their formatting has negligible ongoing CPU and memory cost.

## Hosting

- Run a single bot process.
- The bot streams Opus directly; FFmpeg is only needed if you convert audio before uploading it.
- The start command limits the V8 old-generation heap to 128 MB. If FadeHost reports memory errors, try its normal Node startup command instead.
- 256 MB is a tight limit; actual memory use depends on Node.js, native voice buffers, and host overhead.
- Monitor the host's daily network traffic quota. Voice streaming traffic depends on the encoded audio bitrate and how long the bot is connected.

## Presence

The bot uses a normal Discord bot account and displays the activity **Trying to be a human.**
