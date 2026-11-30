# A Thousand Years Radio (low-memory build)

A minimal Discord voice bot that continuously loops a local Ogg Opus audio file. It streams pre-encoded Opus directly and does not run FFmpeg on the host.

## Requirements

- Node.js 22.12 or newer
- A Discord bot invited to your server
- View Channel, Connect, and Speak permissions in the configured voice channel
- An audio file you own or are licensed to stream

## Prepare and upload the audio

The bot expects the real file at `music/song.ogg`, encoded as Ogg Opus. Convert your MP3 on your own computer (not on the 256 MB host):

```bash
ffmpeg -i song.mp3 -vn -c:a libopus -b:a 96k -ac 2 -ar 48000 -application audio music/song.ogg
```

**Important:** `music/song.ogg` is not included in the Git repository. After deploying the repo, upload the converted file into the `music` folder using FadeHost's file manager. Do not just rename an MP3 to `.ogg`. The bot checks for the Ogg and Opus headers at startup and exits with a clear error if the file is missing or invalid.

Only use audio you have the rights to stream and upload to your hosting service.

## Configure

Set this environment variable in your host's panel:

- `BOT_TOKEN`: Discord bot token (keep secret).

The target voice channel is configured in `index.js` as `1460296255094919318`.

Install dependencies with `npm install`, then start with `npm start`. The start script limits the V8 old-generation heap to 128 MB to leave room for native buffers and the operating system. If your host reports out-of-memory errors, remove the `--max-old-space-size=128` flag and use the host's normal Node startup command.

## Slash commands

The bot registers three server slash commands at startup:

- `/join` — join the configured voice channel and start playback. Safe to run if the bot is already connected.
- `/leave` — stop playback and leave; automatic reconnect stays paused until `/join` or a bot restart.
- `/status` — show voice connection and player state without changing them.

When inviting or reinstalling the bot, include both the `bot` and `applications.commands` OAuth scopes. The bot needs View Channel, Connect, and Speak permissions in the configured voice channel.

## Hosting notes

- Use Node.js 22.12+.
- Set startup command to `npm start`.
- Run only one copy of the bot.
- Avoid dashboard libraries, web servers, extra Discord intents, and unnecessary dependencies.
- A 256 MB plan is tight; actual memory use also includes Node.js, Discord voice networking, native buffers, and host overhead. This setup reduces usage but cannot guarantee it will fit every provider's limits.

## Behavior

- Shows a Discord **Streaming** activity named "Trying to be a human."
- Automatically loops the track when it reaches the end.
- Reuses an existing voice connection instead of replacing it when `/join` is run again.
- Attempts to reconnect after voice disconnects.
- Uses a normal Discord bot account, not a user-account self-bot.
