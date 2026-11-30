# A Thousand Years Radio (low-memory build)

A minimal Discord voice bot that continuously loops a local Ogg Opus audio file. This build avoids runtime transcoding and does not spawn FFmpeg, reducing CPU and memory overhead on small free hosting plans.

## Requirements

- Node.js 22.12 or newer
- A Discord bot invited to your server
- A voice channel with View Channel, Connect, and Speak permissions
- An audio file you own or are licensed to stream

## Prepare the audio once

The bot now expects `music/song.ogg` encoded as Ogg Opus. Convert your MP3 on your own computer (not on the 256 MB host) using FFmpeg:

```bash
ffmpeg -i song.mp3 -vn -c:a libopus -b:a 96k -ac 2 -ar 48000 -application audio music/song.ogg
```

Upload the resulting `music/song.ogg` into the project's `music` folder. The bot streams the encoded Opus packets directly, with no FFmpeg process running on the host.

Only use audio you have the rights to stream and distribute to your hosting service.

## Configure

Set these environment variables in your host's panel:

- `BOT_TOKEN`: Discord bot token (keep secret).
- The target voice channel is configured in `index.js` as `1460296255094919318`; no server or channel ID environment variables are needed.

Install dependencies with `npm install`, then start with `npm start`. The start script limits the V8 old-generation heap to 128 MB to leave room for native buffers and the operating system. If your host reports out-of-memory errors, remove the `--max-old-space-size=128` flag and use the host's normal Node startup command.

## Slash commands

The bot registers three lightweight server slash commands automatically at startup. They use Discord's existing Guilds intent and add no extra runtime package:

- `/join` — join the configured voice channel and start playback.
- `/leave` — stop playback and leave; automatic reconnect stays paused until `/join` or a bot restart.
- `/status` — show voice connection and player state.

When inviting or reinstalling the bot, include both the `bot` and `applications.commands` OAuth scopes. The bot needs View Channel, Connect, and Speak permissions in the configured voice channel.

## Hosting notes

- Use Node.js 22.12+.
- Set startup command to `npm start`.
- Do not run multiple copies of the bot.
- Avoid adding dashboard libraries, web servers, extra Discord intents, or unnecessary dependencies.
- A 256 MB plan is tight; actual memory use also includes Node.js, Discord voice networking, native buffers, and the host's own overhead. This setup reduces usage but cannot guarantee it will fit every provider's limits.

## Behavior

- Shows the activity status "Trying to be a human."
- Automatically loops the track when it reaches the end.
- Attempts to reconnect after voice disconnects.
- Uses a normal Discord bot account, not a user-account self-bot.
