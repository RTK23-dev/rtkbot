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
- Add or remove tracks in the repository's `music/` folder and redeploy/restart the bot for the playlist to be rescanned. Files in nested subfolders are not scanned.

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

- `/join` — connect to the configured channel and start or resume the playlist.
- `/leave` — stop playback and disconnect.
- `/status` — show connection state, current track, and playlist count.

The bot joins automatically on startup and stays connected while playback is idle. It reconnects after an unexpected voice disconnect. It leaves only after `/leave` or when the hosting process stops/restarts.

## Hosting

- Run a single bot process.
- The bot streams Opus directly; FFmpeg is only needed if you convert audio before uploading it.
- The start command limits the V8 old-generation heap to 128 MB. If FadeHost reports memory errors, try its normal Node startup command instead.
- 256 MB is a tight limit; actual memory use depends on Node.js, native voice buffers, and host overhead.
- Monitor the host's daily network traffic quota. Voice streaming traffic depends on the encoded audio bitrate and how long the bot is connected.

## Presence

The bot uses a normal Discord bot account and displays the activity **Trying to be a human.**
