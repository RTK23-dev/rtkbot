const {
  ActivityType, ChannelType, Client, EmbedBuilder, Events, GatewayIntentBits,
  MessageFlags, Options, REST, Routes,
} = require("discord.js");
const { AudioPlayerStatus } = require("@discordjs/voice");
const path = require("node:path");
const { inspect } = require("node:util");
const { discoverTracks, displayTrackName, resolveTrack, trackChoices, formatTime } = require("./playlist");
const { VoiceSessions, QUEUE_LIMIT } = require("./sessions");
const { buildCommands, canAutocomplete, selectVoiceChannel } = require("./commands");
const { AccessStore, PublicCommandLimiter, CATEGORY_LABELS, authorizeInteraction, acknowledgeCommand, isAuthorized } = require("./access");
const { trackLabel, sessionOverview, statusDetails, playbackProgress } = require("./presentation");

const BOT_TOKEN = process.env.BOT_TOKEN;
const VOICE_CHANNEL_ID = process.env.VOICE_CHANNEL_ID || "1460296255094919318";
const MUSIC_DIR = path.join(__dirname, "music");
const EMBED_COLOR = 0x5865F2;
const MAX_VOICE_SESSIONS = Number(process.env.MAX_VOICE_SESSIONS || 2);
const ACCESS_FILE = process.env.ACCESS_FILE || path.join(__dirname, "data", "access.json");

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
const access = new AccessStore(ACCESS_FILE);
const publicLimiter = new PublicCommandLimiter();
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
      const choices = !shuttingDown && canAutocomplete(interaction, access, sessions.get(interaction.guildId))
        ? trackChoices(playlist, interaction.options.getFocused()) : [];
      await interaction.respond(choices);
    } catch (error) {
      console.warn("Track autocomplete failed:", error.message);
    }
    return;
  }
  if (!interaction.isChatInputCommand()) return;
  let decision;
  try {
    if (shuttingDown) {
      await interaction.reply({ content: "The bot is shutting down.", flags: MessageFlags.Ephemeral });
      return;
    }

    decision = authorizeInteraction(interaction, access, sessions.get(interaction.guildId));
    if (!await acknowledgeCommand(interaction, decision, publicLimiter)) return;
    const session = sessions.get(interaction.guildId);
    // The network acknowledgement may have allowed a revoke or voice move to
    // occur. Recheck permissions and membership before executing any action.
    if (shuttingDown || !authorizeInteraction(interaction, access, session).allowed) {
      await interaction.editReply("Command cancelled because access or voice state changed.");
      return;
    }
    const reply = (title, description, color) => interaction.editReply({ embeds: [createEmbed(title, description, color)] });

    switch (interaction.commandName) {
      case "access": {
        // The policy above requires one of the two trusted operator IDs.
        const action = interaction.options.getSubcommand();
        if (access.loadError) return await reply("Access storage unavailable", "Permissions are disabled until the access file is repaired or removed and the bot is restarted.", 0xFEE75C);
        if (action === "list") {
          const entries = access.list(interaction.guildId);
          const pages = Math.max(1, Math.ceil(entries.length / 10));
          const page = Math.max(1, Math.min(interaction.options.getInteger("page") ?? 1, pages));
          const lines = entries.slice((page - 1) * 10, page * 10).map(entry =>
            `<@${entry.userId}> (\`${entry.userId}\`) — ${entry.categories.map(c => CATEGORY_LABELS[c]).join(", ")}`);
          const embed = createEmbed("Server access · Private", lines.length ? lines.join("\n") : "No delegated command access in this server.")
            .addFields({ name: "Page", value: `${page}/${pages} · ${entries.length} members` },
              { name: "Trusted operators", value: "The two configured operator IDs always retain full access. Server administrators have no automatic privileges." });
          return await interaction.editReply({ embeds: [embed] });
        }
        const category = interaction.options.getString("category", true);
        if (action === "grant") {
          const user = interaction.options.getUser("user", true);
          if (isAuthorized(user.id)) return await reply("Already authorized", "Trusted operators already have full access.");
          if (user.bot) return await reply("Cannot grant access", "Choose a human server member.");
          // Resolved members normally accompany a user option. A single REST
          // fetch is only needed if the member was not in the interaction payload.
          const member = interaction.options.getMember("user") ??
            await interaction.guild.members.fetch({ user: user.id, cache: false }).catch(() => null);
          if (!member) return await reply("Cannot grant access", "Could not verify that user is a member of this server. Try again.");
          const changed = access.grant(interaction.guildId, user.id, category);
          return await reply(changed ? "Access granted" : "Already granted", `<@${user.id}> · **${CATEGORY_LABELS[category]}**\nApplies only to this server. Private operator commands remain restricted.`);
        }
        if (action === "revoke") {
          const user = interaction.options.getUser("user");
          const id = interaction.options.getString("user_id");
          if (Boolean(user) === Boolean(id)) return await reply("Choose one user", "Provide either a member or a user ID, not both.");
          const userId = user?.id ?? id;
          if (isAuthorized(userId)) return await reply("Cannot revoke operator", "Trusted operator IDs are configured separately.");
          const changed = access.revoke(interaction.guildId, userId, category);
          return await reply(changed ? "Access revoked" : "No matching grant", `<@${userId}> · **${category === "all" ? "All delegated access" : CATEGORY_LABELS[category]}**\nApplies only to this server.`);
        }
        return await reply("Unknown access action", "Use /access grant, revoke, or list.");
      }
      case "join":
      case "idle": {
        const mode = interaction.commandName === "join" ? "music" : "idle";
        const channel = selectVoiceChannel(interaction, mode, decision.operator ? homeChannel : null);
        if (mode === "music" && !playlist.length) {
          return await reply("Playlist is empty", "Add valid Ogg Opus files and use /reload.", 0xFEE75C);
        }
        const active = sessions.start(channel, mode);
        const detail = mode === "idle" ? "No music will play." :
          active.playbackStatus === AudioPlayerStatus.Paused ? "Playback is paused; use /resume." :
          "The sequential playlist will play and loop.";
        return await reply(active.ready ? "Voice session ready" : "Voice session requested",
          `<#${channel.id}> · **${mode === "music" ? "Music" : "Idle"}**\n${detail}\nVoice: ${active.voiceStatus}. Use /nowplaying to check playback.`);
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
        const embed = createEmbed("RTK Radio · Commands", "Public information is available to everyone. Music controls require permission from a trusted bot operator.")
          .addFields(
            { name: "Public", value: "`/nowplaying` · Current track\n`/playlist [page]` · Browse tracks\n`/queue list` · Upcoming songs\n`/help` · Show commands" },
            { name: "Playback permission", value: "`/play track` · Choose a song\n`/replay` · Restart\n`/pause` · Pause\n`/resume` · Resume\n`/skip` · Next track" },
            { name: "Queue permission", value: "`/queue add/remove/clear` · Manage upcoming tracks" },
            { name: "Voice permission", value: "`/join [channel]` · Play the playlist\n`/idle [channel]` · Stay connected silently\n`/leave` · Disconnect" },
            { name: "Operator tools (private)", value: "`/access`, `/status`, `/sessions`, `/reload`, `/send`, `/eval` are reserved for the configured bot operators." },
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
    // Public replies must never leak raw host paths, stack traces, or internal
    // error details. Keep useful known validation messages, otherwise generic.
    const publicMessage = /^(Queue is full \(10 tracks\)\.|Start a music session with \/join first\.|That track is no longer in the playlist\.|Join a regular voice channel in this server or select one using the channel option\.|I need View Channel, Connect and \(for music\) Speak permissions, and room in that voice channel\.|Voice session limit reached \(\d+\)\. Use \/leave in another server first\.)$/.test(error.message)
      ? error.message : "The command could not be completed. Please try again or ask a bot operator.";
    const message = decision?.private ? `Command failed: ${error.message}`.slice(0, 1900) : publicMessage;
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
