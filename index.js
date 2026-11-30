const {
  ActivityType,
  Client,
  GatewayIntentBits,
  Events,
  REST,
  Routes,
  SlashCommandBuilder,
} = require("discord.js");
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

function validateTrack() {
  if (!fs.existsSync(TRACK_PATH)) {
    throw new Error("Missing music/song.ogg. Upload the actual file to FadeHost's music folder.");
  }

  const stat = fs.statSync(TRACK_PATH);
  if (!stat.isFile() || stat.size < 128) {
    throw new Error("music/song.ogg is empty or is not a valid audio file.");
  }

  const fd = fs.openSync(TRACK_PATH, "r");
  try {
    const header = Buffer.alloc(Math.min(stat.size, 128 * 1024));
    const bytesRead = fs.readSync(fd, header, 0, header.length, 0);
    const beginning = header.subarray(0, bytesRead);
    if (!beginning.includes(Buffer.from("OggS")) ||
        !beginning.includes(Buffer.from("OpusHead"))) {
      throw new Error("music/song.ogg must be an Ogg Opus file (not MP3 renamed to .ogg).");
    }
  } finally {
    fs.closeSync(fd);
  }
}

try {
  validateTrack();
} catch (error) {
  console.error(error.message);
  process.exit(1);
}

const client = new Client({ intents: [GatewayIntentBits.Guilds] });
const player = createAudioPlayer({
  behaviors: { noSubscriber: NoSubscriberBehavior.Pause },
});

let connection;
let connectionAttempt;
let retryTimer;
let restartTimer;
let shuttingDown = false;
let manuallyLeft = false;

function playTrack() {
  if (shuttingDown || manuallyLeft) return;
  if (!connection || connection.state.status !== VoiceConnectionStatus.Ready) {
    console.log("Playback waiting: voice connection is not Ready.");
    return;
  }
  if (player.state.status === AudioPlayerStatus.Playing ||
      player.state.status === AudioPlayerStatus.Buffering) return;

  const input = fs.createReadStream(TRACK_PATH, { highWaterMark: 64 * 1024 });
  input.once("error", (error) => {
    console.error("Audio file read error:", error.message);
  });

  const resource = createAudioResource(input, {
    inputType: StreamType.OggOpus,
  });

  player.play(resource);
  console.log("Submitted music/song.ogg to the audio player.");
}

function scheduleReconnect(delay = 10_000) {
  if (shuttingDown || manuallyLeft || retryTimer) return;

  console.log(`Voice reconnect scheduled in ${Math.round(delay / 1000)} seconds.`);
  retryTimer = setTimeout(() => {
    retryTimer = undefined;
    connectToVoice().catch((error) => {
      console.error("Voice reconnect failed:", error.stack || error.message);
      scheduleReconnect(15_000);
    });
  }, delay);
  retryTimer.unref?.();
}

function watchConnection(activeConnection) {
  activeConnection.on("stateChange", (oldState, newState) => {
    console.log(`Voice state: ${oldState.status} -> ${newState.status}`);

    if (newState.status === VoiceConnectionStatus.Ready) {
      clearTimeout(restartTimer);
      restartTimer = setTimeout(playTrack, 250);
      restartTimer.unref?.();
    } else if (newState.status === VoiceConnectionStatus.Disconnected) {
      scheduleReconnect(7_000);
    }
  });

  activeConnection.on("error", (error) => {
    console.error("Voice connection error:", error.stack || error.message);
  });
}

async function connectToVoice() {
  if (connectionAttempt) return connectionAttempt;

  const attempt = (async () => {
    const channel = await client.channels.fetch(VOICE_CHANNEL_ID);
    if (!channel || !channel.isVoiceBased() || !channel.guild) {
      throw new Error(`Configured channel ${VOICE_CHANNEL_ID} is missing or is not a voice channel.`);
    }

    if (shuttingDown || manuallyLeft) return;

    // Keep a healthy or in-progress connection. A Disconnected connection
    // cannot reliably recover by waiting for Ready; replace only that stale
    // connection (never replace Signalling/Connecting during a repeated /join).
    if (!connection ||
        connection.state.status === VoiceConnectionStatus.Destroyed ||
        connection.state.status === VoiceConnectionStatus.Disconnected) {
      if (connection && connection.state.status !== VoiceConnectionStatus.Destroyed) {
        connection.destroy();
      }
      connection = joinVoiceChannel({
        channelId: channel.id,
        guildId: channel.guild.id,
        adapterCreator: channel.guild.voiceAdapterCreator,
        selfDeaf: true,
      });
      watchConnection(connection);
    }

    const activeConnection = connection;
    activeConnection.subscribe(player);

    if (activeConnection.state.status !== VoiceConnectionStatus.Ready) {
      try {
        await entersState(activeConnection, VoiceConnectionStatus.Ready, 45_000);
      } catch (error) {
        if (connection === activeConnection &&
            activeConnection.state.status !== VoiceConnectionStatus.Ready) {
          activeConnection.destroy();
          connection = undefined;
        }
        throw error;
      }
    }

    if (shuttingDown || manuallyLeft || connection !== activeConnection) return;

    activeConnection.subscribe(player);
    console.log(`Voice connection ready in #${channel.name}.`);
    clearTimeout(restartTimer);
    playTrack();
  })();

  connectionAttempt = attempt;
  try {
    await attempt;
  } finally {
    if (connectionAttempt === attempt) connectionAttempt = undefined;
  }
}

player.on(AudioPlayerStatus.Playing, () => {
  console.log("Audio player: Playing.");
});

player.on(AudioPlayerStatus.Idle, () => {
  if (shuttingDown || manuallyLeft) return;
  console.log("Track ended; looping.");
  clearTimeout(restartTimer);
  restartTimer = setTimeout(playTrack, 300);
  restartTimer.unref?.();
});

player.on("error", (error) => {
  console.error("Audio player error:", error.stack || error.message);
  clearTimeout(restartTimer);
  restartTimer = setTimeout(playTrack, 3_000);
  restartTimer.unref?.();
});

async function registerSlashCommands(guildId) {
  const commands = [
    new SlashCommandBuilder()
      .setName("join")
      .setDescription("Join the configured voice channel and play the music loop."),
    new SlashCommandBuilder()
      .setName("leave")
      .setDescription("Stop playback and leave the voice channel."),
    new SlashCommandBuilder()
      .setName("status")
      .setDescription("Show voice connection and playback status."),
  ].map((command) => command.toJSON());

  const rest = new REST({ version: "10" }).setToken(process.env.BOT_TOKEN);
  await rest.put(
    Routes.applicationGuildCommands(client.user.id, guildId),
    { body: commands },
  );
  console.log("Registered /join, /leave, and /status.");
}

client.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.isChatInputCommand()) return;

  try {
    await interaction.deferReply({ ephemeral: true });

    if (interaction.commandName === "join") {
      // Idempotent: joining an already-connected bot only ensures playback.
      manuallyLeft = false;
      clearTimeout(retryTimer);
      retryTimer = undefined;
      await connectToVoice();

      const state = player.state.status;
      await interaction.editReply(
        state === AudioPlayerStatus.Playing
          ? "Already in the voice channel; music is playing."
          : "Connected to the voice channel. The music player is starting.",
      );
      return;
    }

    if (interaction.commandName === "leave") {
      manuallyLeft = true;
      clearTimeout(retryTimer);
      retryTimer = undefined;
      clearTimeout(restartTimer);
      restartTimer = undefined;

      player.stop(true);
      if (connection) {
        const oldConnection = connection;
        connection = undefined;
        oldConnection.destroy();
      }

      await interaction.editReply("Stopped playback and left the voice channel. Use /join to reconnect.");
      return;
    }

    if (interaction.commandName === "status") {
      const voiceState = connection?.state.status ?? "Not connected";
      const playbackState = player.state.status;
      await interaction.editReply([
        `**Voice:** ${voiceState}`,
        `**Playback:** ${playbackState}`,
        `**Audio file:** music/song.ogg`,
        `**Target channel:** <#${VOICE_CHANNEL_ID}>`,
        "**Loop:** Enabled",
      ].join("\n"));
    }
  } catch (error) {
    console.error(`Command /${interaction.commandName} failed:`, error.stack || error.message);
    const reply = `Command failed: ${error.message}`;
    if (interaction.deferred || interaction.replied) {
      await interaction.editReply(reply).catch(() => {});
    } else {
      await interaction.reply({ content: reply, ephemeral: true }).catch(() => {});
    }
  }
});

client.once(Events.ClientReady, async (readyClient) => {
  console.log(`Logged in as ${readyClient.user.tag}`);
  readyClient.user.setPresence({
    activities: [{
      name: "Trying to be a human.",
      type: ActivityType.Streaming,
      url: "https://www.twitch.tv/discord",
    }],
    status: "online",
  });

  try {
    const targetChannel = await client.channels.fetch(VOICE_CHANNEL_ID);
    if (!targetChannel?.guild) throw new Error("Configured voice channel was not found.");
    await registerSlashCommands(targetChannel.guild.id);
  } catch (error) {
    console.error("Slash command registration failed:", error.stack || error.message);
  }

  try {
    await connectToVoice();
  } catch (error) {
    console.error("Initial voice connection failed:", error.stack || error.message);
    scheduleReconnect(10_000);
  }
});

client.on(Events.Error, (error) => {
  console.error("Discord client error:", error.stack || error.message);
});

client.login(process.env.BOT_TOKEN).catch((error) => {
  console.error("Discord login failed:", error);
  process.exit(1);
});

function shutdown() {
  shuttingDown = true;
  manuallyLeft = true;
  clearTimeout(retryTimer);
  clearTimeout(restartTimer);
  player.stop(true);
  if (connection) connection.destroy();
  client.destroy();
}

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
