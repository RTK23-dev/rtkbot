# Discord Music Bot

A lightweight Discord bot that stays in one voice channel and loops `music/song.ogg`.

## Requirements

- Node.js 22.12 or newer
- A Discord bot with **View Channel**, **Connect**, and **Speak** permissions in the target voice channel
- An Ogg Opus audio file at `music/song.ogg`

## Setup

1. Add your Discord bot token as the `BOT_TOKEN` environment variable in FadeHost.
2. Deploy the repository and install dependencies with `npm install`.
3. Start the bot with `npm start`.

The target voice channel is configured in `index.js`. Invite the bot using both OAuth scopes: `bot` and `applications.commands`.

The audio file is included in this repository. It must be genuine Ogg Opus, not MP3 or Ogg Vorbis renamed to `.ogg`. The bot checks the Ogg/Opus identification header at startup and exits with an error if the file is missing or invalid.

To convert an audio file on your own computer:

```bash
ffmpeg -i input.mp3 -vn -c:a libopus -b:a 96k -ac 2 -ar 48000 -application audio music/song.ogg
```

## Commands

- `/join` — connect to the configured channel and start playback.
- `/leave` — stop playback and disconnect.
- `/status` — show connection and playback status.

The bot joins automatically on startup and stays connected while playback is idle. It reconnects after an unexpected voice disconnect. It leaves only after `/leave` or when the hosting process stops/restarts.

## Hosting

- Run a single bot process.
- The bot streams Opus directly; FFmpeg is only needed if you convert audio before uploading it.
- The start command limits the V8 old-generation heap to 128 MB. If FadeHost reports memory errors, try its normal Node startup command instead.
- 256 MB is a tight limit; actual memory use depends on Node.js, native voice buffers, and host overhead.

## Presence

The bot uses a normal Discord bot account and displays the activity **Trying to be a human.**
