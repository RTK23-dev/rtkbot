const {
  ActivityType,
  ChannelType,
  Client,
  EmbedBuilder,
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
const { inspect } = require("node:util");

const BOT_TOKEN = process.env.BOT_TOKEN;
const VOICE_CHANNEL_ID = "1460296255094919318";
const AUTHORIZED_USER_IDS = new Set([
  "1523754829611008148",
  "1503029785314459769",
]);
const MUSIC_DIR = path.join(__dirname, "music");
const RECONNECT_DELAY = 10_000;
const READY_TIMEOUT = 45_000;
const AUDIO_HIGH_WATER_MARK = 64 * 1024;
const EMBED_COLOR = 0x5865F2;

if (!BOT_TOKEN) {
  console.error("Missing required environment variable: BOT_TOKEN");
  process.exit(1);
}

// Validate the Ogg container and Opus identification packet without loading
// the complete audio file into memory.
function validateTrack(trackPath) {
  let fd;

  try {
    const stat = fs.statSync(trackPath);
    if (!stat.isFile() || stat.size < 128) {
      throw new Error("file is empty or too small to be a valid audio file.");
    }

    fd = fs.openSync(trackPath, "r");
    const header = Buffer.alloc(Math.min(stat.size, 64 * 1024));
    const bytesRead = fs.readSync(fd, header, 0, header.length, 0);
    const data = header.subarray(0, bytesRead);

    if (data.toString("ascii", 0, 4) !== "OggS" || data[4] !== 0) {
      throw new Error("file is not an Ogg Opus stream.");
    }

    const segmentCount = data[26];
    const payloadOffset = 27 + segmentCount;
    if (data.length < payloadOffset) {
      throw new Error("Ogg page header is incomplete.");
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
      throw new Error("file does not contain a valid Ogg Opus OpusHead packet.");
    }

    return stat.size;
  } catch (error) {
    if (error.code === "ENOENT") {
      throw new Error("file does not exist.");
    }
    throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

let invalidTrackCount = 0;

function discoverTracks() {
  invalidTrackCount = 0;
  let entries;
  try {
    entries = fs.readdirSync(MUSIC_DIR, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") {
      console.error("Missing music folder. Create music/ and add Ogg Opus files.");
      return [];
    }
    throw error;
  }

  const tracks = [];
  const candidates = entries
    .filter((entry) => entry.isFile() && path.extname(entry.name).toLowerCase() === ".ogg")
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" }));

  for (const name of candidates) {
    const filePath = path.join(MUSIC_DIR, name);
    try {
      const size = validateTrack(filePath);
      tracks.push({ name, path: filePath, size });
      console.log(`Validated music/${name} (${Math.round(size / 1024)} KB).`);
    } catch (error) {
      invalidTrackCount += 1;
      console.error(`Skipping music/${name}:`, error.message);
    }
  }

  if (tracks.length === 0) {
    console.error("No valid Ogg Opus tracks found in music/. Playback is disabled until valid .ogg files are added.");
  } else {
    console.log(`Loaded ${tracks.length} valid track(s) from music/ in filename order.`);
  }
  return tracks;
}

let playlist = discoverTracks();
let currentTrackIndex = -1;
let currentTrackName = null;

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates, GatewayIntentBits.GuildMessages],
});
const player = createAudioPlayer({
  behaviors: { noSubscriber: NoSubscriberBehavior.Pause },
});

let connection;
let connectionAttempt;
let musicGuildId;
const idleConnections = new Map();
let reconnectTimer;
let reconnectAttempts = 0;
let playbackTimer;
let shuttingDown = false;
let manuallyLeft = false;

function clearPlaybackTimer() {
  if (playbackTimer) clearTimeout(playbackTimer);
  playbackTimer = undefined;
}

function schedulePlayback(delay = 250) {
  clearPlaybackTimer();
  if (shuttingDown || manuallyLeft || playlist.length === 0) return;

  playbackTimer = setTimeout(() => {
    playbackTimer = undefined;
    playNextTrack();
  }, delay);
  playbackTimer.unref?.();
}

function playNextTrack() {
  if (shuttingDown || manuallyLeft || playlist.length === 0) return;
  if (!connection || connection.state.status !== VoiceConnectionStatus.Ready) return;
  if (player.state.status === AudioPlayerStatus.Playing ||
      player.state.status === AudioPlayerStatus.Buffering ||
      player.state.status === AudioPlayerStatus.Paused) return;

  // Advance in stable filename order, wrapping to the first track after the last.
  currentTrackIndex = (currentTrackIndex + 1) % playlist.length;
  const track = playlist[currentTrackIndex];
  const input = fs.createReadStream(track.path, { highWaterMark: AUDIO_HIGH_WATER_MARK });

  input.once("error", (error) => {
    console.error(`Audio read error for music/${track.name}:`, error.message);
    if (!shuttingDown && !manuallyLeft) {
      player.stop(true);
      schedulePlayback(1_000);
    }
  });

  try {
    const resource = createAudioResource(input, { inputType: StreamType.OggOpus });
    player.play(resource);
    currentTrackName = track.name;
    console.log(`Playing music/${track.name} (${currentTrackIndex + 1}/${playlist.length}).`);
  } catch (error) {
    input.destroy();
    console.error(`Could not create audio resource for music/${track.name}:`, error.stack || error.message);
    schedulePlayback(1_000);
  }
}

function scheduleReconnect() {
  if (shuttingDown || manuallyLeft || reconnectTimer) return;

  const delay = Math.min(RECONNECT_DELAY * (2 ** reconnectAttempts), 60_000);
  reconnectAttempts = Math.min(reconnectAttempts + 1, 6);
  console.log(`Voice reconnect scheduled in ${Math.round(delay / 1000)} seconds.`);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = undefined;
    connectToVoice().catch((error) => {
      if (shuttingDown || manuallyLeft) return;
      console.error("Voice reconnect failed:", error.stack || error.message);
      scheduleReconnect();
    });
  }, delay);
  reconnectTimer.unref?.();
}

function watchConnection(activeConnection) {
  activeConnection.on("stateChange", (oldState, newState) => {
    console.log(`Voice state: ${oldState.status} -> ${newState.status}`);

    if (newState.status === VoiceConnectionStatus.Ready) {
      reconnectAttempts = 0;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
      schedulePlayback();
    } else if (newState.status === VoiceConnectionStatus.Disconnected ||
               newState.status === VoiceConnectionStatus.Destroyed) {
      scheduleReconnect();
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
    schedulePlayback();
  })();

  connectionAttempt = attempt;
  try {
    await attempt;
  } finally {
    if (connectionAttempt === attempt) connectionAttempt = undefined;
  }
}

player.on(AudioPlayerStatus.Playing, () => {
  console.log(`Audio player: Playing ${currentTrackName ? `music/${currentTrackName}` : "track"}.`);
});

player.on(AudioPlayerStatus.Idle, () => {
  currentTrackName = null;
  if (shuttingDown || manuallyLeft) return;
  console.log("Track finished; advancing to the next playlist item.");
  schedulePlayback(300);
});

player.on("error", (error) => {
  console.error("Audio player error:", error.stack || error.message);
  if (!shuttingDown && !manuallyLeft) schedulePlayback(1_000);
});

function displayTrackName(filename) {
  return path.basename(filename, path.extname(filename))
    .replace(/^\s*\d+\s*[-_. )]+\s*/, "")
    .trim();
}

function createEmbed(title, description, color = EMBED_COLOR) {
  return new EmbedBuilder()
    .setColor(color)
    .setTitle(title)
    .setDescription(description)
    .setFooter({ text: "RTK Radio • Lightweight music bot" })
    .setTimestamp();
}

async function registerSlashCommands(guildId) {
  const commands = [
    new SlashCommandBuilder()
      .setName("join")
      .setDescription("Join the configured voice channel and start the playlist."),
    new SlashCommandBuilder()
      .setName("leave")
      .setDescription("Stop playback and leave the voice channel."),
    new SlashCommandBuilder()
      .setName("status")
      .setDescription("Show voice connection, playlist, and resource status."),
    new SlashCommandBuilder()
      .setName("help")
      .setDescription("Show available music bot commands."),
    new SlashCommandBuilder()
      .setName("nowplaying")
      .setDescription("Show the currently playing track."),
    new SlashCommandBuilder()
      .setName("reload")
      .setDescription("Rescan music/ without restarting the bot."),
    new SlashCommandBuilder()
      .setName("skip")
      .setDescription("Skip the current track."),
    new SlashCommandBuilder()
      .setName("pause")
      .setDescription("Pause the current track."),
    new SlashCommandBuilder()
      .setName("resume")
      .setDescription("Resume paused playback."),
    new SlashCommandBuilder()
      .setName("playlist")
      .setDescription("Show the playlist and current position.")
      .addIntegerOption((option) => option.setName("page").setDescription("Playlist page number.").setMinValue(1).setRequired(false)),
    new SlashCommandBuilder()
      .setName("send")
      .setDescription("Send a message to a text channel in this server.")
      .addChannelOption((option) => option
        .setName("channel")
        .setDescription("The channel to send the message to.")
        .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
        .setRequired(true))
      .addStringOption((option) => option
        .setName("message")
        .setDescription("The message to send.")
        .setRequired(true)
        .setMaxLength(2000)),
    new SlashCommandBuilder()
      .setName("idle")
      .setDescription("Join your current voice channel and stay idle."),
    new SlashCommandBuilder()
      .setName("eval")
      .setDescription("Evaluate JavaScript (bot owner only).")
      .addStringOption((option) => option.setName("code").setDescription("JavaScript to execute.").setRequired(true).setMaxLength(1800)),
  ].map((command) => command.toJSON());

  const rest = new REST({ version: "10" }).setToken(BOT_TOKEN);
  await rest.put(Routes.applicationGuildCommands(client.user.id, guildId), { body: [] });
  await rest.put(Routes.applicationCommands(client.user.id), { body: commands });
  console.log("Registered global owner-only commands.");
}

// Respond to direct bot mentions with varied, low-noise personality messages.
// Cooldowns are intentionally in-memory: no database or background polling is needed.
const mentionReplies = [
  { chance: 0.35, text: "I am ItzRTK, always alive, even when real one couldn't." },
  { chance: 0.18, text: "Still here. The playlist doesn't sleep, and neither do I." },
  { chance: 0.14, text: "Real one may be AFK; I'm still on duty." },
  { chance: 0.12, text: "Alive, online, and keeping the music rolling." },
  { chance: 0.10, text: "Ping received. Your friendly neighborhood background process is alive." },
  { chance: 0.07, text: "Even when the human logs off, the radio stays on." },
  { chance: 0.04, text: "Present. No need to summon me every few seconds, though." },
];
const mentionUserCooldowns = new Map();
const MENTION_USER_COOLDOWN = 30_000;
const MENTION_GLOBAL_COOLDOWN = 7_000;
let lastMentionReplyAt = 0;

client.on(Events.MessageCreate, async (message) => {
  if (!message.inGuild() || message.author.bot || message.webhookId || !client.user) return;
  if (!message.mentions.has(client.user.id)) return;

  const now = Date.now();
  const previousUserReply = mentionUserCooldowns.get(message.author.id) ?? 0;
  if (now - previousUserReply < MENTION_USER_COOLDOWN ||
      now - lastMentionReplyAt < MENTION_GLOBAL_COOLDOWN) return;

  mentionUserCooldowns.set(message.author.id, now);
  lastMentionReplyAt = now;

  // Keep the cooldown map bounded on long-running, low-memory hosts.
  if (mentionUserCooldowns.size > 500) {
    for (const [userId, timestamp] of mentionUserCooldowns) {
      if (now - timestamp >= MENTION_USER_COOLDOWN) mentionUserCooldowns.delete(userId);
      if (mentionUserCooldowns.size <= 400) break;
    }
  }

  const roll = Math.random();
  let cumulativeChance = 0;
  const reply = mentionReplies.find((entry) => {
    cumulativeChance += entry.chance;
    return roll < cumulativeChance;
  }) ?? mentionReplies[0];

  await message.reply({
    content: reply.text,
    allowedMentions: { repliedUser: false },
  }).catch((error) => {
    console.error("Could not reply to bot mention:", error.message);
  });
});

client.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.isChatInputCommand()) return;

  try {
    if (!AUTHORIZED_USER_IDS.has(interaction.user.id)) {
      await interaction.reply({ content: "You are not allowed to use this bot command.", flags: MessageFlags.Ephemeral });
      return;
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    if (interaction.commandName === "eval") {
      const code = interaction.options.getString("code", true);
      try {
        const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
        const execute = new AsyncFunction("client", "player", "playlist", "connection", "process", "require", code);
        const result = await execute(client, player, playlist, connection, process, require);
        let output = result === undefined ? "undefined" : inspect(result, { depth: 2, maxArrayLength: 30, maxStringLength: 1500 });
        if (BOT_TOKEN) output = output.split(BOT_TOKEN).join("[REDACTED BOT TOKEN]");
        await interaction.editReply(("Eval result:\n" + output).slice(0, 1900));
      } catch (error) {
        let message = error.stack || error.message || String(error);
        if (BOT_TOKEN) message = message.split(BOT_TOKEN).join("[REDACTED BOT TOKEN]");
        await interaction.editReply(("Eval error:\n" + message).slice(0, 1900));
      }
      return;
    }

    if (interaction.commandName === "send") {
      const targetChannel = interaction.options.getChannel("channel", true);
      const message = interaction.options.getString("message", true);
      if (!targetChannel.isTextBased() || typeof targetChannel.send !== "function") {
        throw new Error("Choose a server text channel.");
      }
      await targetChannel.send({ content: message, allowedMentions: { parse: [] } });
      await interaction.editReply({ embeds: [createEmbed("Message sent", `Sent your message to <#${targetChannel.id}>.`)] });
      return;
    }

    if (interaction.commandName === "idle") {
      if (!interaction.inGuild() || !interaction.guild) {
        throw new Error("/idle can only be used inside a server.");
      }
      const member = await interaction.guild.members.fetch(interaction.user.id);
      const voiceChannel = member.voice.channel;
      if (!voiceChannel) throw new Error("Join a voice channel first, then run /idle.");
      if (interaction.guildId === musicGuildId) {
        throw new Error("This is the dedicated music server; its voice connection is managed automatically.");
      }

      // Keep at most one auxiliary idle connection to limit voice overhead on the free host.
      for (const [guildId, idleConnection] of idleConnections) {
        if (guildId !== interaction.guildId) {
          if (idleConnection.state.status !== VoiceConnectionStatus.Destroyed) idleConnection.destroy();
          idleConnections.delete(guildId);
        }
      }

      const existing = idleConnections.get(interaction.guildId);
      if (existing?.joinConfig.channelId === voiceChannel.id &&
          [VoiceConnectionStatus.Ready, VoiceConnectionStatus.Connecting].includes(existing.state.status)) {
        await interaction.editReply({ embeds: [createEmbed("Already idle", `I'm already connected to <#${voiceChannel.id}>.`)] });
        return;
      }
      if (existing && existing.state.status !== VoiceConnectionStatus.Destroyed) existing.destroy();
      idleConnections.delete(interaction.guildId);

      const idleConnection = joinVoiceChannel({
        channelId: voiceChannel.id,
        guildId: interaction.guildId,
        adapterCreator: interaction.guild.voiceAdapterCreator,
        selfDeaf: true,
      });
      idleConnections.set(interaction.guildId, idleConnection);
      idleConnection.on("error", (error) => {
        console.error(`Idle voice connection error in guild ${interaction.guildId}:`, error.message);
      });
      idleConnection.on("stateChange", (oldState, newState) => {
        console.log(`Idle voice state in guild ${interaction.guildId}: ${oldState.status} -> ${newState.status}`);
        if (newState.status === VoiceConnectionStatus.Destroyed &&
            idleConnections.get(interaction.guildId) === idleConnection) {
          idleConnections.delete(interaction.guildId);
        }
      });

      try {
        await entersState(idleConnection, VoiceConnectionStatus.Ready, READY_TIMEOUT);
      } catch (error) {
        if (idleConnections.get(interaction.guildId) === idleConnection) idleConnections.delete(interaction.guildId);
        if (idleConnection.state.status !== VoiceConnectionStatus.Destroyed) idleConnection.destroy();
        throw error;
      }

      await interaction.editReply({ embeds: [createEmbed("Joined voice · Idle", `Connected to <#${voiceChannel.id}> without starting playback.`)] });
      return;
    }

    if (interaction.commandName === "join") {
      manuallyLeft = false;
      reconnectAttempts = 0;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = undefined;

      await connectToVoice();
      const message = player.state.status === AudioPlayerStatus.Paused
        ? "Connected successfully, but playback is paused. Use `/resume` to continue."
        : player.state.status === AudioPlayerStatus.Playing
          ? `Already connected. Now playing **${displayTrackName(currentTrackName)}**.`
          : playlist.length
            ? "Connected successfully. The playlist is starting."
            : "Connected, but no valid OGG/Opus tracks were found in music/.";
      await interaction.editReply({ embeds: [createEmbed("Connected to voice", message)] });
      return;
    }

    if (interaction.commandName === "leave") {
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

      await interaction.editReply({ embeds: [createEmbed("Disconnected", "Playback stopped and the bot left the voice channel. Use `/join` to reconnect.")] });
      return;
    }

    if (interaction.commandName === "help") {
      const embed = createEmbed("RTK Radio · Commands", "Owner-only controls for the 24/7 music player.")
        .addFields(
          { name: "Playback", value: "`/join` · Connect and start playback\n`/leave` · Stop and disconnect\n`/pause` · Pause the current track\n`/resume` · Resume playback\n`/skip` · Skip to the next track", inline: false },
          { name: "Playlist", value: "`/nowplaying` · Show the current track\n`/playlist page:<number>` · Browse tracks\n`/reload` · Rescan the music folder", inline: false },
          { name: "Utilities", value: "`/send` · Send a message to a selected text channel\n`/idle` · Join your current voice channel without music", inline: false },
          { name: "Diagnostics", value: "`/status` · Show connection and memory stats\n`/help` · Show this help message", inline: false },
        );
      await interaction.editReply({ embeds: [embed] });
      return;
    }

    if (interaction.commandName === "nowplaying") {
      if (!currentTrackName || ![AudioPlayerStatus.Playing, AudioPlayerStatus.Paused].includes(player.state.status)) {
        await interaction.editReply({ embeds: [createEmbed("Nothing playing", "The player is currently idle.")] });
      } else {
        const embed = createEmbed("♫ Now Playing", `**${displayTrackName(currentTrackName)}**`)
          .addFields(
            { name: "Track", value: `${currentTrackIndex + 1} / ${playlist.length}`, inline: true },
            { name: "Playback", value: player.state.status === AudioPlayerStatus.Paused ? "Paused" : "Playing", inline: true },
            { name: "Format", value: "OGG • Opus", inline: true },
          );
        await interaction.editReply({ embeds: [embed] });
      }
      return;
    }

    if (interaction.commandName === "playlist") {
      if (playlist.length === 0) {
        await interaction.editReply({ embeds: [createEmbed("Playlist is empty", "Add valid OGG/Opus files to `music/`, then use `/reload`.")] });
        return;
      }
      const pageSize = 10;
      const pageCount = Math.max(1, Math.ceil(playlist.length / pageSize));
      const requestedPage = interaction.options.getInteger("page") ?? 1;
      const page = Math.min(requestedPage, pageCount);
      const start = (page - 1) * pageSize;
      const lines = playlist.slice(start, start + pageSize).map((track, offset) => {
        const index = start + offset;
        const name = displayTrackName(track.name);
        return index === currentTrackIndex ? `▶ **${index + 1}. ${name}**` : `${index + 1}. ${name}`;
      });
      const embed = createEmbed(`♫ Playlist · ${playlist.length} tracks`, lines.join("\n"))
        .addFields({ name: "Page", value: `${page} / ${pageCount}`, inline: true });
      await interaction.editReply({ embeds: [embed] });
      return;
    }

    if (interaction.commandName === "reload") {
      const previousTrack = currentTrackName;
      playlist = discoverTracks();
      const preservedIndex = previousTrack
        ? playlist.findIndex((track) => track.name === previousTrack)
        : -1;
      currentTrackIndex = preservedIndex;
      const nextStep = previousTrack && preservedIndex >= 0
        ? `Current track position preserved (${preservedIndex + 1}/${playlist.length}).`
        : "The current stream will finish; the refreshed playlist will be used next.";
      await interaction.editReply({
        embeds: [createEmbed("Playlist refreshed", `**${playlist.length} valid** · **${invalidTrackCount} rejected**\n${nextStep}`)],
      });
      if (playlist.length > 0 && player.state.status === AudioPlayerStatus.Idle) schedulePlayback(0);
      return;
    }

    if (interaction.commandName === "skip") {
      if (playlist.length === 0) {
        await interaction.editReply({ embeds: [createEmbed("Playlist is empty", "There are no valid OGG/Opus tracks to skip to.", 0xFEE75C)] });
        return;
      }
      const wasActive = player.state.status === AudioPlayerStatus.Playing ||
        player.state.status === AudioPlayerStatus.Buffering ||
        player.state.status === AudioPlayerStatus.Paused;
      if (wasActive) {
        player.stop(true);
      } else {
        schedulePlayback(0);
      }
      await interaction.editReply({ embeds: [createEmbed("Track skipped", wasActive ? "Moving to the next track." : "Playback was idle; starting the next track.")] });
      return;
    }

    if (interaction.commandName === "pause") {
      if (player.state.status !== AudioPlayerStatus.Playing) {
        await interaction.editReply({ embeds: [createEmbed("Cannot pause", "There is no actively playing track.")] });
        return;
      }
      player.pause(true);
      await interaction.editReply({ embeds: [createEmbed("Playback paused", currentTrackName ? displayTrackName(currentTrackName) : "Current track paused.")] });
      return;
    }

    if (interaction.commandName === "resume") {
      if (player.state.status !== AudioPlayerStatus.Paused) {
        await interaction.editReply({ embeds: [createEmbed("Nothing to resume", "Playback is not paused.")] });
        return;
      }
      player.unpause();
      await interaction.editReply({ embeds: [createEmbed("Playback resumed", currentTrackName ? displayTrackName(currentTrackName) : "Current track resumed.")] });
      return;
    }

    if (interaction.commandName === "status") {
      const voiceStatus = connection?.state.status ?? "Not connected";
      const playbackStatus = player.state.status;
      const memory = process.memoryUsage();
      const mb = (bytes) => (bytes / 1024 / 1024).toFixed(1) + " MB";
      const uptimeSeconds = Math.floor(process.uptime());
      const uptime = Math.floor(uptimeSeconds / 86400) + "d " +
        Math.floor((uptimeSeconds % 86400) / 3600) + "h " +
        Math.floor((uptimeSeconds % 3600) / 60) + "m";
      const embed = createEmbed("Bot Status", "Live playback and process health.", voiceStatus === VoiceConnectionStatus.Ready ? 0x57F287 : 0xFEE75C)
        .addFields(
          { name: "Voice", value: String(voiceStatus), inline: true },
          { name: "Playback", value: String(playbackStatus), inline: true },
          { name: "Current track", value: currentTrackName ? displayTrackName(currentTrackName) : "None", inline: true },
          { name: "Playlist", value: `${playlist.length} valid · ${invalidTrackCount} rejected`, inline: true },
          { name: "Position", value: currentTrackIndex >= 0 ? `${currentTrackIndex + 1}/${playlist.length}` : "Not started", inline: true },
          { name: "Voice channel", value: `<#${VOICE_CHANNEL_ID}>`, inline: true },
          { name: "Memory (RSS)", value: mb(memory.rss), inline: true },
          { name: "V8 heap", value: `${mb(memory.heapUsed)} / ${mb(memory.heapTotal)}`, inline: true },
          { name: "Uptime", value: uptime, inline: true },
        );
      await interaction.editReply({ embeds: [embed] });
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
    musicGuildId = targetChannel.guild.id;
    await registerSlashCommands(musicGuildId);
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
  if (oldConnection && oldConnection.state.status !== VoiceConnectionStatus.Destroyed) oldConnection.destroy();
  for (const idleConnection of idleConnections.values()) {
    if (idleConnection.state.status !== VoiceConnectionStatus.Destroyed) idleConnection.destroy();
  }
  idleConnections.clear();
  client.destroy();
}

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
