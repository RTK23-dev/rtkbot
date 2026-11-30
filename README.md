# A Thousand Years Radio (low-memory build)

A minimal Discord voice bot that loops a local Ogg Opus audio file. It streams pre-encoded Opus directly and does not run FFmpeg on the host.

## Requirements

- Node.js 22.12 or newer
- A Discord bot invited to your server
- View Channel, Connect, and Speak permissions in the configured voice channel
- Audio you own or are licensed to stream

## Audio file

The bot reads exactly `music/song.ogg`. The file is present in the GitHub repository at [music/song.ogg](music/song.ogg), so it should be included when FadeHost deploys the latest commit. If your host's file manager does not show it, redeploy/pull the latest repository or upload the file manually.

It must be Ogg Opus, not MP3 or Ogg Vorbis renamed to `.ogg`. To convert an MP3 on your own computer:

```bash
ffmpeg -i song.mp3 -vn -c:a libopus -b:a 96k -ac 2 -ar 48000 -application audio music/song.ogg
```

The bot checks for Ogg and Opus headers at startup and prints a clear error if the file is missing or not Ogg Opus.

## Configure

Set this environment variable in FadeHost:

- `BOT_TOKEN`: Discord bot token (keep secret).

The target voice channel is configured in `index.js` as `1460296255094919318`.

Install dependencies with `npm install`, then start with `npm start`. The start script limits the V8 old-generation heap to 128 MB. If your host reports out-of-memory errors, remove the `--max-old-space-size=128` flag and use the host's normal Node startup command.

## Slash commands

- `/join` — join the configured voice channel and start playback. Safe to run when already connected.
- `/leave` — stop playback and leave. Automatic reconnect stays paused until `/join` or a restart.
- `/status` — show voice connection and player state without changing them.

Invite the bot with both `bot` and `applications.commands` OAuth scopes. Grant View Channel, Connect, and Speak in the target voice channel.

## Always-connected behavior

On startup, the bot joins the configured voice channel. It stays connected even if playback is idle or the track has ended; playback state does not control whether the voice connection is kept. If Discord drops the voice connection, the bot attempts to create a fresh connection. It leaves only when `/leave` is used or the hosting process stops/restarts.

## Hosting notes

- Use Node.js 22.12+ and start with `npm start`.
- Run only one bot process.
- Avoid dashboards, web servers, extra intents, and unnecessary dependencies.
- 256 MB is tight; native voice buffers and host overhead mean memory use depends on the provider.

## Presence

The bot displays a Discord **Streaming** activity named "Trying to be a human." It uses a normal Discord bot account, not a user-account self-bot.
