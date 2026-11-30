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

if (!process.env.BOT_TOKEN) {
  console.error("Missing required environment variable: BOT_TOKEN");
  process.exit(1);
}

const VOICE_CHANNEL_ID = "1460296255094919318";
const TRACK_PATH = path.join(__dirname, "music", "song.ogg");

if (!fs.existsSync(TRACK_PATH)) {
  console.error("Missing music/song.ogg. Upload a valid Ogg Opus file to the music folder.");
  process.exit(1);
}

const client = new Client({ intents: [GatewayIntentBits.Guilds] });
const player = createAudioPlayer({
  behaviors: { noSubscriber: NoSubscriberBehavior.Play },
});

let connection;
let connectionAttempt;
let retryTimer;
let restartTimer;
let shuttingDown = false;

function playTrack() {
  if (shuttingDown || !connection || connection.state.status !== VoiceConnectionStatus.Ready) {
    console.log("Playback not started: voice connection is not ready.");
    return;
  }
  if (player.state.status === AudioPlayerStatus.Playing) return;

  const input = fs.createReadStream(TRACK_PATH);
  input.on("error", (error) => console.error("Audio file read error:", error.message));

  const resource = createAudioResource(input, {
    inputType: StreamType.OggOpus,
    metadata: { title: "Looping track" },
  });

  player.play(resource);
  console.log("Started playing music/song.ogg");
}

function scheduleReconnect(delay = 10_000) {
  if (shuttingDown || retryTimer) return;
  console.log(`Will retry voice connection in ${Math.round(delay / 1000)} seconds.`);
  retryTimer = setTimeout(() => {
    retryTimer = undefined;
    connectToVoice().catch((error) => {
      console.error("Voice reconnect failed:", error.stack || error.message);
      scheduleReconnect(15_000);
    });
  }, delay);
  retryTimer.unref?.();
}

async function connectToVoice() {
  // All startup/reconnect paths share one in-flight attempt.
  if (connectionAttempt) return connectionAttempt;

  connectionAttempt = (async () => {
    const channel = await client.channels.fetch(VOICE_CHANNEL_ID);
    if (!channel || !channel.isVoiceBased() || !channel.guild) {
      throw new Error(`Channel ${VOICE_CHANNEL_ID} is missing or is not a guild voice channel.`);
    }

    if (connection && connection.state.status !== VoiceConnectionStatus.Destroyed) {
      if (connection.state.status === VoiceConnectionStatus.Ready) {
        connection.subscribe(player);
        if (player.state.status !== AudioPlayerStatus.Playing) playTrack();
        return;
      }
      connection.destroy();
      connection = undefined;
    }

    const nextConnection = joinVoiceChannel({
      channelId: channel.id,
      guildId: channel.guild.id,
      adapterCreator: channel.guild.voiceAdapterCreator,
      selfDeaf: true,
    });

    connection = nextConnection;
    nextConnection.subscribe(player);

    nextConnection.on("stateChange", (oldState, newState) => {
      console.log(`Voice state: ${oldState.status} -> ${newState.status}`);
      if (newState.status === VoiceConnectionStatus.Disconnected) {
        scheduleReconnect(7_000);
      }
    });

    nextConnection.on("error", (error) => {
      console.error("Voice connection error:", error.message);
    });

    nextConnection.on("stateChange", (_oldState, newState) => {
      if (newState.status === VoiceConnectionStatus.Ready &&
          player.state.status !== AudioPlayerStatus.Playing) {
        clearTimeout(restartTimer);
        restartTimer = setTimeout(playTrack, 500);
        restartTimer.unref?.();
      }
    });

    try {
      await entersState(nextConnection, VoiceConnectionStatus.Ready, 45_000);
    } catch (error) {
      if (connection === nextConnection) {
        nextConnection.destroy();
        connection = undefined;
      }
      throw error;
    }

    if (shuttingDown || connection !== nextConnection) return;

    console.log(`Voice connection ready in #${channel.name}.`);
    clearTimeout(restartTimer);
    playTrack();
  })();

  try {
    await connectionAttempt;
  } finally {
    connectionAttempt = undefined;
  }
}

player.on(AudioPlayerStatus.Playing, () => {
  console.log("Audio player state: Playing");
});

player.on(AudioPlayerStatus.Idle, () => {
  if (shuttingDown) return;
  console.log("Track ended; looping.");
  clearTimeout(restartTimer);
  restartTimer = setTimeout(playTrack, 500);
  restartTimer.unref?.();
});

player.on("error", (error) => {
  console.error("Audio player error:", error.message);
  clearTimeout(restartTimer);
  restartTimer = setTimeout(playTrack, 3_000);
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
    console.error("Initial voice connection failed:", error.stack || error.message);
    scheduleReconnect(10_000);
  }
});

client.on(Events.Error, (error) => console.error("Discord client error:", error));

client.login(process.env.BOT_TOKEN).catch((error) => {
  console.error("Discord login failed:", error);
  process.exit(1);
});

function shutdown() {
  shuttingDown = true;
  clearTimeout(retryTimer);
  clearTimeout(restartTimer);
  player.stop(true);
  if (connection) connection.destroy();
  client.destroy();
}

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
