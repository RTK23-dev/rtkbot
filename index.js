const {
  ActivityType,
  Client,
  Events,
  GatewayIntentBits,
  MessageFlags,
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

const BOT_TOKEN = process.env.BOT_TOKEN;
const VOICE_CHANNEL_ID = "1460296255094919318";
const TRACK_PATH = path.join(__dirname, "music", "song.ogg");
const RECONNECT_DELAY = 10_000;
const READY_TIMEOUT = 45_000;

if (!BOT_TOKEN) {
  console.error("Missing required environment variable: BOT_TOKEN");
  process.exit(1);
}

function validateTrack() {
  let fd;

  try {
    const stat = fs.statSync(TRACK_PATH);
    if (!stat.isFile() || stat.size < 128) {
      throw new Error("music/song.ogg is empty or is not a valid audio file.");
    }

    fd = fs.openSync(TRACK_PATH, "r");
    const header = Buffer.alloc(Math.min(stat.size, 64 * 1024));
    const bytesRead = fs.readSync(fd, header, 0, header.length, 0);
    const data = header.subarray(0, bytesRead);

    // The first Ogg page must contain the complete Opus identification packet.
    if (data.toString("ascii", 0, 4) !== "OggS" || data[4] !== 0) {
      throw new Error("music/song.ogg must be an Ogg Opus file.");
    }

    const segmentCount = data[26];
    const payloadOffset = 27 + segmentCount;
    if (data.length < payloadOffset) {
      throw new Error("music/song.ogg has an incomplete Ogg page header.");
    }

    let packetLength = 0;
    let packetComplete = false;
    for (let i = 0; i < segmentCount; i += 1) {
      const segmentLength = data[27 + i];
      packetLength += segmentLength;
      if (segmentLength < 255) {
        packetComplete = true;
        break;
      }
    }

    if (!packetComplete || packetLength < 19 ||
        data.toString("ascii", payloadOffset, payloadOffset + 8) !== "OpusHead") {
      throw new Error("music/song.ogg must contain an Ogg Opus OpusHead packet (not MP3/Vorbis renamed to .ogg).");
    }
  } catch (error) {
    if (error.code === "ENOENT") {
      throw new Error("Missing music/song.ogg. Add the audio file to the deployed music folder.");
    }
    throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

let trackValid = true;
try {
  validateTrack();
} catch (error) {
  trackValid = false;
  console.error("Audio validation failed:", error.message);
  console.error("The bot will stay online and join the voice channel, but playback is disabled until music/song.ogg is replaced with a genuine Ogg Opus file.");
}

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
});
const player = createAudioPlayer({
  behaviors: { noSubscriber: NoSubscriberBehavior.Pause },
});

let connection;
let connectionAttempt;
let reconnectTimer;
let playbackTimer;
let shuttingDown = false;
let manuallyLeft = false;

function clearPlaybackTimer() {
  if (playbackTimer) clearTimeout(playbackTimer);
  playbackTimer = undefined;
}

function schedulePlayback(delay = 250) {
  clearPlaybackTimer();
  if (shuttingDown || manuallyLeft) return;

  playbackTimer = setTimeout(() => {
    playbackTimer = undefined;
    playTrack();
  }, delay);
  playbackTimer.unref?.();
}

function playTrack() {
  if (shuttingDown || manuallyLeft || !trackValid) return;
  if (!connection || connection.state.status !== VoiceConnectionStatus.Ready) return;
  if (player.state.status === AudioPlayerStatus.Playing ||
      player.state.status === AudioPlayerStatus.Buffering) return;

  const input = fs.createReadStream(TRACK_PATH, { highWaterMark: 64 * 1024 });
  input.once("error", (error) => {
    console.error("Audio file read error:", error.message);
  });

  try {
    const resource = createAudioResource(input, { inputType: StreamType.OggOpus });
    player.play(resource);
    console.log("Submitted music/song.ogg to the audio player.");
  } catch (error) {
    input.destroy();
    console.error("Could not create audio resource:", error.stack || error.message);
    schedulePlayback(3_000);
  }
}

function scheduleReconnect(delay = RECONNECT_DELAY) {
  if (shuttingDown || manuallyLeft || reconnectTimer) return;

  console.log(`Voice reconnect scheduled in ${Math.round(delay / 1000)} seconds.`);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = undefined;
    connectToVoice().catch((error) => {
      if (shuttingDown || manuallyLeft) return;
      console.error("Voice reconnect failed:", error.stack || error.message);
      scheduleReconnect(15_000);
    });
  }, delay);
  reconnectTimer.unref?.();
}

function watchConnection(activeConnection) {
  activeConnection.on("stateChange", (oldState, newState) => {
    console.log(`Voice state: ${oldState.status} -> ${newState.status}`);

    if (newState.status === VoiceConnectionStatus.Ready) {
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
      schedulePlayback();
    } else if (newState.status === VoiceConnectionStatus.Disconnected ||
               newState.status === VoiceConnectionStatus.Destroyed) {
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
    if (!channel?.isVoiceBased() || !channel.guild) {
      throw new Error(`Configured channel ${VOICE_CHANNEL_ID} is missing or is not a voice channel.`);
    }
    if (shuttingDown || manuallyLeft) return;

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
        await entersState(activeConnection, VoiceConnectionStatus.Ready, READY_TIMEOUT);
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
  schedulePlayback(300);
});

player.on("error", (error) => {
  console.error("Audio player error:", error.stack || error.message);
  schedulePlayback(3_000);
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

  const rest = new REST({ version: "10" }).setToken(BOT_TOKEN);
  await rest.put(Routes.applicationGuildCommands(client.user.id, guildId), {
    body: commands,
  });
  console.log("Registered /join, /leave, and /status.");
}

client.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.isChatInputCommand()) return;

  try {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    if (interaction.commandName === "join") {
      manuallyLeft = false;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = undefined;

      await connectToVoice();
      await interaction.editReply(
        player.state.status === AudioPlayerStatus.Playing
          ? "Already in the voice channel; music is playing."
          : "Connected to the voice channel. The music player is starting.",
      );
      return;
    }

    if (interaction.commandName === "leave") {
      manuallyLeft = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
      clearPlaybackTimer();

      // Release the in-flight slot so a later /join can start a fresh attempt.
      // The old attempt checks connection identity before touching new state.
      connectionAttempt = undefined;
      player.stop(true);

      const oldConnection = connection;
      connection = undefined;
      if (oldConnection && oldConnection.state.status !== VoiceConnectionStatus.Destroyed) {
        oldConnection.destroy();
      }

      await interaction.editReply("Stopped playback and left the voice channel. Use /join to reconnect.");
      return;
    }

    if (interaction.commandName === "status") {
      await interaction.editReply([
        `**Voice:** ${connection?.state.status ?? "Not connected"}`,
        `**Playback:** ${player.state.status}`,
        `**Audio file:** music/song.ogg (${trackValid ? "valid Ogg Opus" : "invalid — playback disabled"})`,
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
      await interaction.reply({ content: reply, flags: MessageFlags.Ephemeral }).catch(() => {});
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
    scheduleReconnect();
  }
});

client.on(Events.Error, (error) => {
  console.error("Discord client error:", error.stack || error.message);
});

client.login(BOT_TOKEN).catch((error) => {
  console.error("Discord login failed:", error.stack || error.message);
  process.exit(1);
});

function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  manuallyLeft = true;

  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = undefined;
  clearPlaybackTimer();
  connectionAttempt = undefined;
  player.stop(true);

  const oldConnection = connection;
  connection = undefined;
  if (oldConnection && oldConnection.state.status !== VoiceConnectionStatus.Destroyed) {
    oldConnection.destroy();
  }
  client.destroy();
}

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
