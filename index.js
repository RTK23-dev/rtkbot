const {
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
let manuallyLeft = false;

function playTrack() {
  if (shuttingDown || manuallyLeft || !connection || connection.state.status !== VoiceConnectionStatus.Ready) {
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
  if (shuttingDown || manuallyLeft || retryTimer) return;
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

    if (shuttingDown || manuallyLeft || connection !== nextConnection) return;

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
  if (shuttingDown || manuallyLeft) return;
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


async function registerSlashCommands(guildId) {
  const commands = [
    new SlashCommandBuilder()
      .setName("join")
      .setDescription("Make the bot join its configured voice channel and play music."),
    new SlashCommandBuilder()
      .setName("leave")
      .setDescription("Make the bot leave the voice channel and stop playback."),
    new SlashCommandBuilder()
      .setName("status")
      .setDescription("Show the bot's voice and playback status."),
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
    if (interaction.commandName === "join") {
      manuallyLeft = false;
      clearTimeout(retryTimer);
      retryTimer = undefined;
      await connectToVoice();
      await interaction.reply({
        content: "Joined the configured voice channel. Playback is starting or already running.",
        ephemeral: true,
      });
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
        connection.destroy();
        connection = undefined;
      }
      await interaction.reply({
        content: "Left the voice channel and stopped playback. Use /join to reconnect.",
        ephemeral: true,
      });
      return;
    }

    if (interaction.commandName === "status") {
      const voiceState = connection?.state.status ?? "Not connected";
      const playbackState = player.state.status;
      await interaction.reply({
        content: [
          `**Voice:** ${voiceState}`,
          `**Playback:** ${playbackState}`,
          `**Target channel:** <#${VOICE_CHANNEL_ID}>`,
          `**Auto-loop:** Enabled`,
        ].join("\\n"),
        ephemeral: true,
      });
    }
  } catch (error) {
    console.error(`Command /${interaction.commandName} failed:`, error.stack || error.message);
    const reply = {
      content: `Command failed: ${error.message}`,
      ephemeral: true,
    };
    if (interaction.replied || interaction.deferred) {
      await interaction.followUp(reply).catch(() => {});
    } else {
      await interaction.reply(reply).catch(() => {});
    }
  }
});

client.once(Events.ClientReady, async (readyClient) => {
  console.log(`Logged in as ${readyClient.user.tag}`);
  readyClient.user.setPresence({
    activities: [{ name: "Trying to be a human." }],
    status: "online",
  });

  try {
    const targetChannel = await client.channels.fetch(VOICE_CHANNEL_ID);
    if (!targetChannel?.guild) throw new Error("Configured voice channel was not found.");
    await registerSlashCommands(targetChannel.guild.id);
  } catch (error) {
    console.error("Slash command registration failed:", error.message);
  }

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
  manuallyLeft = true;
  clearTimeout(retryTimer);
  clearTimeout(restartTimer);
  player.stop(true);
  if (connection) connection.destroy();
  client.destroy();
}

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
