# A Thousand Years Radio

A small Discord bot that joins one configured voice channel and continuously repeats a local audio file.

## Requirements

- Node.js 22.12 or newer
- A Discord application/bot invited to your server
- A voice channel the bot can access
- An audio file you own or are licensed to stream

## Setup

1. Install dependencies with `npm install`.
2. Copy `.env.example` values into your hosting provider's environment/secrets settings.
3. Put your permitted audio file at `music/song.mp3`.
4. Start the bot with `npm start`.

The bot reads these environment variables:

- `BOT_TOKEN`: Discord bot token (keep secret).
- `GUILD_ID`: ID of your Discord server.
- `VOICE_CHANNEL_ID`: ID of the voice channel to join.

## Discord permissions

Invite the bot with the `bot` scope and grant **View Channel**, **Connect**, and **Speak** for the target voice channel. Do not share your bot token publicly.

## Quaxly

Create a Node.js service, upload this repository, set the start command to `npm start`, choose Node.js 22.12+, and add the three environment variables above. Keep the service running. Hosting availability and restarts depend on your Quaxly plan.

## Audio

The repository intentionally does not contain copyrighted music. Add only audio you have the rights to stream and distribute to the hosting service. Name the file `song.mp3`; the bot will loop it continuously.

## Notes

- The bot automatically restarts the track when it ends.
- It attempts to reconnect if the voice connection drops.
- This is a normal Discord bot account, not a user-account self-bot.
