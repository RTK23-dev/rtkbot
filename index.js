const {
  ActivityType, ChannelType, Client, EmbedBuilder, Events, GatewayIntentBits,
  MessageFlags, Options, REST, Routes,
} = require("discord.js");
const { AudioPlayerStatus } = require("@discordjs/voice");
const path = require("node:path");
const { inspect } = require("node:util");
const { discoverTracks, displayTrackName, resolveTrack, trackChoices, formatTime } = require("./playlist");
const { VoiceSessions, QUEUE_LIMIT } = require("./sessions");
const { buildCommands, isAuthorized, canAutocomplete, selectVoiceChannel } = require("./commands");
const { trackLabel, sessionOverview, statusDetails, playbackProgress } = require("./presentation");

const BOT_TOKEN = process.env.BOT_TOKEN;
const VOICE_CHANNEL_ID = process.env.VOICE_CHANNEL_ID || "1460296255094919318";
const MUSIC_DIR = path.join(__dirname, "music");
const EMBED_COLOR = 0x5865F2;
const MAX_VOICE_SESSIONS = Number(process.env.MAX_VOICE_SESSIONS || 2);

if (!BOT_TOKEN) {
  console.error("Missing required environment variable: BOT_TOKEN");
  process.exit(1);
}
if (!Number.isInteger(MAX_VOICE_SESSIONS) || MAX_VOICE_SESSIONS < 1 || MAX_VOICE_SESSIONS > 10) {
  console.error("MAX_VOICE_SESSIONS must be an integer from 1 to 10.");
  process.exit(1);
}

let { tracks: playlist, invalidTrackCount } = discoverTracks(MUSIC_DIR);
const sessions = new VoiceSessions({ tracks: playlist, limit: MAX_VOICE_SESSIONS });
let homeChannel;
let shuttingDown = false;

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates, GatewayIntentBits.GuildMessages],
  makeCache: Options.cacheWithLimits({
    ...Options.DefaultMakeCacheSettings,
    MessageManager: 0,
    ReactionManager: 0,
    GuildMemberManager: {
      maxSize: 100,
      keepOverLimit: member => member.id === member.client.user?.id,
    },
  }),
  allowedMentions: { parse: [], repliedUser: false },
});

function createEmbed(title, description, color = EMBED_COLOR) {
  return new EmbedBuilder()
    .setColor(color)
    .setTitle(title)
    .setDescription(description)
    .setFooter({ text: "RTK Radio • Lightweight music bot" })
    .setTimestamp();
}

async function registerSlashCommands(homeLookup) {
  const commands = buildCommands();

  const rest = new REST({ version: "10" }).setToken(BOT_TOKEN);
  // Global registration must not depend on access to the home voice channel.
  await rest.put(Routes.applicationCommands(client.user.id), { body: commands });
  console.log("Registered global commands.");
  // Remove the legacy home-guild registration after the global update succeeds.
  await homeLookup;
  if (homeChannel && !shuttingDown) {
    try {
      await rest.put(Routes.applicationGuildCommands(client.user.id, homeChannel.guild.id), { body: [] });
    } catch (error) {
      console.warn("Legacy guild command cleanup failed:", error.message);
    }
  }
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
  if (!message.mentions.users.has(client.user.id)) return;

  const now = Date.now();
  const previousUserReply = mentionUserCooldowns.get(message.author.id) ?? 0;
  if (now - previousUserReply < MENTION_USER_COOLDOWN ||
      now - lastMentionReplyAt < MENTION_GLOBAL_COOLDOWN) return;

  mentionUserCooldowns.set(message.author.id, now);
  lastMentionReplyAt = now;

  // Keep the cooldown map bounded on long-running, low-memory hosts.
  if (mentionUserCooldowns.size >= 500) {
    for (const [userId, timestamp] of mentionUserCooldowns) {
      if (now - timestamp >= MENTION_USER_COOLDOWN) mentionUserCooldowns.delete(userId);
      if (mentionUserCooldowns.size <= 400) break;
    }
  }

  while (mentionUserCooldowns.size > 500) mentionUserCooldowns.delete(mentionUserCooldowns.keys().next().value);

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


const statusLabel = (session) => session?.playbackStatus ?? "inactive";

client.on(Events.InteractionCreate, async interaction => {
  if (interaction.isAutocomplete()) {
    try {
      const choices = !shuttingDown && canAutocomplete(interaction)
        ? trackChoices(playlist, interaction.options.getFocused()) : [];
      await interaction.respond(choices);
    } catch (error) {
      console.warn("Track autocomplete failed:", error.message);
    }
    return;
  }
  if (!interaction.isChatInputCommand()) return;
  try {
    if (!isAuthorized(interaction.user.id)) {
      await interaction.reply({ content: "You are not allowed to use this bot command.", flags: MessageFlags.Ephemeral });
      return;
    }
    if (!interaction.inGuild() || !interaction.guild || shuttingDown) {
      await interaction.reply({ content: "Use this command in a server while the bot is online.", flags: MessageFlags.Ephemeral });
      return;
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const session = sessions.get(interaction.guildId);
    const reply = (title, description, color) => interaction.editReply({ embeds: [createEmbed(title, description, color)] });

    switch (interaction.commandName) {
      case "join":
      case "idle": {
        const mode = interaction.commandName === "join" ? "music" : "idle";
        const channel = selectVoiceChannel(interaction, mode, homeChannel);
        if (mode === "music" && !playlist.length) {
          return await reply("Playlist is empty", "Add valid Ogg Opus files and use /reload.", 0xFEE75C);
        }
        const active = sessions.start(channel, mode);
        const detail = mode === "idle" ? "No music will play." :
          active.playbackStatus === AudioPlayerStatus.Paused ? "Playback is paused; use /resume." :
          "The sequential playlist will play and loop.";
        return await reply(active.ready ? "Voice session ready" : "Voice session requested",
          `<#${channel.id}> · **${mode === "music" ? "Music" : "Idle"}**\n${detail}\nVoice: ${active.voiceStatus}. Use /status to check progress.`);
      }
      case "play": {
        const track = resolveTrack(playlist, interaction.options.getString("track", true));
        if (!track) return await reply("Track not found", "Choose a song from autocomplete or enter its playlist number.", 0xFEE75C);
        if (!session?.playNow(track.name)) return await reply("Start music first", "Use /join in this server, then choose a song.");
        return await reply("♫ Track selected", `**${trackLabel(track)}**
${session.ready ? "Starting now." : "Will start when voice is ready."}
The normal playlist continues from this song after any queued tracks.`);
      }
      case "replay": {
        const track = session?.currentTrack;
        if (!session?.replay()) return await reply("Cannot replay", "No current playlist track to restart.");
        return await reply("♫ Replaying", `**${trackLabel(track)}**
Restarting in this server only.`);
      }
      case "queue": {
        if (!session || session.mode !== "music") return await reply("Start music first", "Use /join in this server to manage its queue.");
        const action = interaction.options.getSubcommand();
        if (action === "add") {
          const track = resolveTrack(playlist, interaction.options.getString("track", true));
          if (!track) return await reply("Track not found", "Choose a song from autocomplete or enter its playlist number.", 0xFEE75C);
          const position = session.queueTrack(track.name);
          return await reply("Added to queue", `**${trackLabel(track)}**
Position: ${position} / ${QUEUE_LIMIT}${session.blocked ? "\nPlayback is blocked by audio errors. Use /play, /skip or /reload to retry." : ""}`);
        }
        if (action === "remove") {
          const removed = session.removeQueued(interaction.options.getInteger("position", true));
          return await reply(removed ? "Removed from queue" : "Invalid position", removed ? displayTrackName(removed).slice(0, 120) : "Use /queue list to see valid positions.");
        }
        if (action === "clear") return await reply("Queue cleared", `Removed ${session.clearQueue()} upcoming tracks. The current song continues.`);
        const lines = session.queue.map((name, i) => {
          const track = playlist.find(t => t.name === name);
          return `${i + 1}. ${trackLabel(track)}`;
        });
        const embed = createEmbed(`♫ Queue · ${session.queue.length}/${QUEUE_LIMIT}`,
          lines.length ? lines.join("\n") : "No requests queued. The sequential playlist will continue.")
          .addFields({ name: "Now playing", value: trackLabel(session.currentTrack) });
        return await interaction.editReply({ embeds: [embed] });
      }
      case "sessions": {
        const active = [...sessions.sessions.values()];
        const music = active.filter(s => s.mode === "music").length;
        const embed = createEmbed("Active voice sessions", `**${active.length}/${sessions.limit}** connections · ${music} music · ${active.length - music} idle`);
        if (active.length) embed.addFields(active.map(sessionOverview));
        else embed.addFields({ name: "No active sessions", value: "Use /join or /idle in a server." });
        return await interaction.editReply({ embeds: [embed] });
      }
      case "leave": {
        const left = sessions.leave(interaction.guildId);
        return await reply(left ? "Disconnected" : "Not connected",
          left ? "Stopped this server's session and canceled reconnects. Other servers are unaffected." :
            "There is no active voice session in this server.");
      }
      case "eval": {
        // Deliberately unrestricted debugging for the two trusted IDs. This is not a sandbox.
        const code = interaction.options.getString("code", true);
        try {
          const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
          const execute = new AsyncFunction("client", "player", "playlist", "connection", "process", "require", "sessions", code);
          const result = await execute(client, session?.player, playlist, session?.connection, process, require, sessions);
          let output = result === undefined ? "undefined" : inspect(result, { depth: 2, maxArrayLength: 30, maxStringLength: 1500 });
          if (BOT_TOKEN) output = output.split(BOT_TOKEN).join("[REDACTED BOT TOKEN]");
          return await interaction.editReply(("Eval result:\n" + output).slice(0, 1900));
        } catch (error) {
          let message = error.stack || error.message || String(error);
          if (BOT_TOKEN) message = message.split(BOT_TOKEN).join("[REDACTED BOT TOKEN]");
          return await interaction.editReply(("Eval error:\n" + message).slice(0, 1900));
        }
      }
      case "send": {
        const channel = interaction.options.getChannel("channel", true);
        const message = interaction.options.getString("message", true);
        if (!channel.isTextBased() || typeof channel.send !== "function" || channel.guildId !== interaction.guildId) {
          throw new Error("Choose a text channel in this server.");
        }
        await channel.send({ content: message, allowedMentions: { parse: [] } });
        return await reply("Message sent", `Sent your message to <#${channel.id}>.`);
      }
      case "help": {
        const embed = createEmbed("RTK Radio · Commands", "Playback controls apply to this server. /reload and /sessions are shared.")
          .addFields(
            { name: "Playback", value: "`/join [channel]` · Play the playlist\n`/idle [channel]` · Stay connected silently\n`/leave` · Stop and disconnect\n`/pause` · Pause\n`/resume` · Resume\n`/skip` · Next track\n`/play track` · Choose a song\n`/replay` · Restart current song" },
            { name: "Playlist", value: "`/nowplaying` · Current track\n`/playlist [page]` · Browse tracks\n`/reload` · Rescan the shared local music folder\n`/queue add/list/remove/clear` · Manage upcoming tracks" },
            { name: "Utilities", value: "`/send` · Send a message\n`/status` · Server playback and host health\n`/sessions` · List all active voice sessions\n`/eval` · Trusted operator debugging" },
          );
        return await interaction.editReply({ embeds: [embed] });
      }
      case "nowplaying": {
        if (!session?.currentTrackName) return await reply("Nothing playing", "Start playback in this server with /join.");
        const position = session.currentTrackIndex;
        const embed = createEmbed("♫ Now Playing", `**${displayTrackName(session.currentTrackName).slice(0, 200)}**\n${playbackProgress(session)}`)
          .addFields(
            { name: "Track", value: position < 0 ? "Removed from playlist" : `${position + 1} / ${playlist.length}`, inline: true },
            { name: "Playback", value: statusLabel(session), inline: true },
            { name: "Format", value: "OGG • Opus", inline: true },
            { name: "Up next", value: trackLabel(session.upcomingTrack), inline: false },
            { name: "Queued", value: `${session.queue.length}/${QUEUE_LIMIT}`, inline: true },
          );
        return await interaction.editReply({ embeds: [embed] });
      }
      case "playlist": {
        if (!playlist.length) return await reply("Playlist is empty", "Add Ogg Opus files to music/, then use /reload.");
        const pageSize = 10;
        const pages = Math.ceil(playlist.length / pageSize);
        const page = Math.max(1, Math.min(interaction.options.getInteger("page") ?? 1, pages));
        const start = (page - 1) * pageSize;
        const lines = playlist.slice(start, start + pageSize).map((track, offset) => {
          const line = `${start + offset + 1}. ${trackLabel(track)}`;
          return track.name === session?.currentTrackName ? `▶ **${line}**` : line;
        });
        const embed = createEmbed(`♫ Playlist · ${playlist.length} tracks`, lines.join("\n"))
          .addFields({ name: "Page", value: `${page} / ${pages}`, inline: true });
        if (playlist.every(track => track.durationMs > 0)) {
          embed.addFields({ name: "Approx. playlist duration", value: formatTime(playlist.reduce((total, track) => total + track.durationMs, 0)), inline: true });
        }
        return await interaction.editReply({ embeds: [embed] });
      }
      case "reload": {
        ({ tracks: playlist, invalidTrackCount } = discoverTracks(MUSIC_DIR));
        sessions.reload(playlist);
        return await reply("Playlist refreshed", `**${playlist.length} valid** · **${invalidTrackCount} rejected**\nAll servers share the updated list; current streams can finish naturally. Removed songs were pruned from queues.`);
      }
      case "skip": {
        const skipped = session?.skip();
        return await reply(skipped ? "Track skipped" : "Cannot skip", skipped ? "Moving to the next track in this server." : "Start a music session with /join first.");
      }
      case "pause": {
        const paused = session?.player?.pause(true);
        return await reply(paused ? "Playback paused" : "Cannot pause", paused ? "Paused in this server only." : "There is no actively playing track.");
      }
      case "resume": {
        const resumed = session?.player?.unpause();
        return await reply(resumed ? "Playback resumed" : "Nothing to resume", resumed ? "Resumed in this server only." : "Playback is not paused.");
      }
      case "status": {
        const memory = process.memoryUsage();
        const mb = bytes => (bytes / 1024 / 1024).toFixed(1) + " MB";
        const seconds = Math.floor(process.uptime());
        const uptime = `${Math.floor(seconds / 86400)}d ${Math.floor(seconds % 86400 / 3600)}h ${Math.floor(seconds % 3600 / 60)}m`;
        const embed = createEmbed("Bot Status", "This server's playback and shared process health.", session?.ready ? 0x57F287 : 0xFEE75C)
          .addFields(
            { name: "Voice", value: session?.voiceStatus ?? "Not connected", inline: true },
            { name: "Playback", value: statusLabel(session), inline: true },
            { name: "Current track", value: trackLabel(session?.currentTrack), inline: true },
            { name: "Playlist", value: `${playlist.length} valid · ${invalidTrackCount} rejected`, inline: true },
            { name: "Voice channel", value: session ? `<#${session.channelId}>` : "None", inline: true },
            { name: "Voice sessions", value: `${sessions.sessions.size} / ${sessions.limit}`, inline: true },
            { name: "Memory (RSS)", value: mb(memory.rss), inline: true },
            { name: "V8 heap", value: `${mb(memory.heapUsed)} / ${mb(memory.heapTotal)}`, inline: true },
            { name: "Uptime", value: uptime, inline: true },
            ...statusDetails(session, sessions.lastEnd(interaction.guildId)),
          );
        return await interaction.editReply({ embeds: [embed] });
      }
      default:
        return await reply("Unknown command", "Use /help to see the current commands.");
    }
  } catch (error) {
    console.error(`Command /${interaction.commandName} failed:`, error.stack || error.message);
    const message = `Command failed: ${error.message}`.slice(0, 1900);
    if (interaction.deferred || interaction.replied) await interaction.editReply(message).catch(() => {});
    else await interaction.reply({ content: message, flags: MessageFlags.Ephemeral }).catch(() => {});
  }
});

// Release resources when the bot is removed from a server or a voice channel is deleted.
client.on(Events.GuildDelete, guild => sessions.leave(guild.id, "Bot removed from server"));
client.on(Events.ChannelDelete, channel => {
  if (channel.guild && sessions.get(channel.guild.id)?.channelId === channel.id) sessions.leave(channel.guild.id, "Voice channel deleted");
});
// Keep the retry target in sync when Discord moves the bot, without initiating a second join.
client.on(Events.VoiceStateUpdate, (oldState, newState) => {
  if (newState.id !== client.user?.id) return;
  const session = sessions.get(newState.guild.id);
  if (!session) return;
  if (newState.channel) session.channel = newState.channel;
  else if (oldState.channelId && session.connection && oldState.channelId === session.channelId) {
    // An actual gateway removal (e.g. a moderator disconnect) is not an invitation to rejoin.
    sessions.leave(newState.guild.id, "Discord removed the bot from voice");
  }
});

client.once(Events.ClientReady, async readyClient => {
  console.log(`Logged in as ${readyClient.user.tag}`);
  readyClient.user.setPresence({
    activities: [{ name: "Trying to be a human.", type: ActivityType.Streaming, url: "https://www.twitch.tv/discord" }],
    status: "online",
  });
  const homeLookup = (async () => {
    try {
      const channel = await client.channels.fetch(VOICE_CHANNEL_ID);
      if (channel?.type !== ChannelType.GuildVoice) throw new Error("Configured channel is not a regular voice channel.");
      homeChannel = channel;
      if (!shuttingDown && !sessions.get(channel.guild.id) && channel.joinable && channel.speakable && playlist.length) {
        sessions.start(channel, "music");
      } else if (!channel.joinable || !channel.speakable) {
        console.warn("Home voice channel is not joinable/speakable. Check permissions.");
      }
    } catch (error) {
      console.warn("Home voice startup failed:", error.message);
    }
  })();
  if (!shuttingDown) {
    await registerSlashCommands(homeLookup).catch(error => console.error("Slash command registration failed:", error.message));
  }
});

client.on(Events.Error, error => console.error("Discord client error:", error.message));
client.login(BOT_TOKEN).catch(error => {
  console.error("Discord login failed:", error.message);
  process.exit(1);
});

function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  sessions.shutdown();
  client.destroy();
}

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
