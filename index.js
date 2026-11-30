const { Client, GatewayIntentBits, Events } = require("discord.js");
const {
  AudioPlayerStatus,
  NoSubscriberBehavior,
  StreamType,
  VoiceConnectionStatus,
  createAudioPlayer,
  createAudioResource,
  entersState,
  joinVoiceChannel,
} = require("@discordjs/voice");
const fs = require("node:fs");
const path = require("node:path");

const required = ["BOT_TOKEN", "GUILD_ID", "VOICE_CHANNEL_ID"];
for (const key of required) {
  if (!process.env[key]) {
    console.error(`Missing required environment variable: ${key}`);
    process.exit(1);
  }
}

// Pre-encoded Ogg Opus avoids spawning FFmpeg or transcoding during playback.
const TRACK_PATH = path.join(__dirname, "music", "song.ogg");
if (!fs.existsSync(TRACK_PATH)) {
  console.error("Missing music/song.ogg. See README for the one-time MP3 conversion command.");
  process.exit(1);
}

const client = new Client({ intents: [GatewayIntentBits.Guilds] });
const player = createAudioPlayer({
  behaviors: { noSubscriber: NoSubscriberBehavior.Play },
});

let connection;
let reconnecting = false;
let retryTimer;
let restartTimer;

function playTrack() {
  if (!connection || connection.state.status !== VoiceConnectionStatus.Ready) return;
  const input = fs.createReadStream(TRACK_PATH);
  const resource = createAudioResource(input, {
    inputType: StreamType.OggOpus,
  });
  player.play(resource);
}

async function connectToVoice() {
  const guild = await client.guilds.fetch(process.env.GUILD_ID);
  const channel = await guild.channels.fetch(process.env.VOICE_CHANNEL_ID);
  if (!channel || !channel.isVoiceBased()) {
    throw new Error("VOICE_CHANNEL_ID does not point to a voice channel.");
  }

  connection = joinVoiceChannel({
    channelId: channel.id,
    guildId: guild.id,
    adapterCreator: guild.voiceAdapterCreator,
    selfDeaf: true,
  });
  connection.subscribe(player);

  connection.on("stateChange", (_oldState, newState) => {
    if (newState.status === VoiceConnectionStatus.Disconnected) {
      scheduleReconnect(5_000);
    }
  });

  await entersState(connection, VoiceConnectionStatus.Ready, 30_000);
  console.log(`Connected to voice channel: ${channel.name}`);
  playTrack();
}

function scheduleReconnect(delay) {
  if (reconnecting || retryTimer) return;
  retryTimer = setTimeout(() => {
    retryTimer = undefined;
    recoverVoice();
  }, delay);
  retryTimer.unref?.();
}

async function recoverVoice() {
  if (reconnecting) return;
  reconnecting = true;
  try {
    if (connection) {
      connection.removeAllListeners();
      connection.destroy();
      connection = undefined;
    }
    await connectToVoice();
  } catch (error) {
    console.error("Voice reconnect failed:", error.message);
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      recoverVoice();
    }, 15_000);
    retryTimer.unref?.();
  } finally {
    reconnecting = false;
  }
}

player.on(AudioPlayerStatus.Idle, () => {
  clearTimeout(restartTimer);
  restartTimer = setTimeout(playTrack, 300);
  restartTimer.unref?.();
});

player.on("error", (error) => {
  console.error("Audio player error:", error.message);
  clearTimeout(restartTimer);
  restartTimer = setTimeout(playTrack, 2_000);
  restartTimer.unref?.();
});

client.once(Events.ClientReady, async (readyClient) => {
  console.log(`Logged in as ${readyClient.user.tag}`);
  readyClient.user.setPresence({
    activities: [{ name: "Trying to be a human." }],
    status: "online",
  });
  try {
    await connectToVoice();
  } catch (error) {
    console.error("Initial voice connection failed:", error.message);
    scheduleReconnect(10_000);
  }
});

client.on(Events.Error, (error) => console.error("Discord client error:", error));
client.login(process.env.BOT_TOKEN);

function shutdown() {
  clearTimeout(retryTimer);
  clearTimeout(restartTimer);
  player.stop(true);
  if (connection) connection.destroy();
  client.destroy();
}
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
