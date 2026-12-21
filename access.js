const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { MessageFlags } = require("discord.js");

// Both existing trusted operators retain full access, including delegation.
// Never add server administrators, roles, or delegated users to this set.
const AUTHORIZED_USER_IDS = new Set(["1523754829611008148", "1503029785314459769"]);
const GRANT_CATEGORIES = Object.freeze(["playback", "queue", "voice"]);
const CATEGORY_LABELS = Object.freeze({ playback: "Playback controls", queue: "Queue management", voice: "Voice connection controls" });
const MAX_GRANTS = 200;
const MAX_GUILD_GRANTS = 50;
const MAX_FILE_BYTES = 128 * 1024;

function isAuthorized(id) { return AUTHORIZED_USER_IDS.has(id); }

function commandCategory(name, subcommand = null) {
  switch (name) {
    case "help":
    case "nowplaying":
    case "playlist": return "public";
    case "play":
    case "replay":
    case "skip":
    case "pause":
    case "resume": return "playback";
    case "join":
    case "idle":
    case "leave": return "voice";
    case "queue":
      if (subcommand === "list") return "public";
      if (["add", "remove", "clear"].includes(subcommand)) return "queue";
      return "operator";
    // All existing sensitive commands, and unknown/future commands, fail closed.
    default: return "operator";
  }
}

function interactionCategory(interaction) {
  return commandCategory(interaction.commandName,
    interaction.commandName === "queue" ? interaction.options.getSubcommand(false) : null);
}

function canUse(store, guildId, userId, category) {
  if (!guildId) return false;
  if (isAuthorized(userId)) return true;
  if (category === "public") return true;
  return GRANT_CATEGORIES.includes(category) && !!store?.has(guildId, userId, category);
}

// Owners may control their own bot from anywhere. Delegated controls cannot
// hijack an occupied voice channel or move the bot to an unrelated channel.
function authorizeInteraction(interaction, store, session) {
  const category = interactionCategory(interaction);
  const operator = isAuthorized(interaction.user.id);
  const decision = { category, operator, private: category === "operator" };
  if (!interaction.inGuild() || !interaction.guildId || !interaction.guild) {
    return { ...decision, allowed: false, reason: "Use this command in a server." };
  }
  if (!canUse(store, interaction.guildId, interaction.user.id, category)) {
    return { ...decision, allowed: false, reason: category === "operator"
      ? "This command is reserved for trusted bot operators."
      : `You do not have ${CATEGORY_LABELS[category] || "this"} permission in this server. Ask a bot operator.` };
  }
  if (!operator && category !== "public") {
    const voiceState = interaction.guild.voiceStates.cache.get(interaction.user.id);
    const memberChannel = voiceState?.channelId ?? voiceState?.channel?.id;
    if (!memberChannel) return { ...decision, allowed: false, reason: "Join a voice channel first." };
    if (session && memberChannel !== session.channelId) {
      return { ...decision, allowed: false, reason: "Join the bot's current voice channel to control it." };
    }
    if (category === "voice" && ["join", "idle"].includes(interaction.commandName)) {
      const selected = interaction.options.getChannel("channel");
      if (selected && selected.id !== memberChannel) {
        return { ...decision, allowed: false, reason: "You can only select your own voice channel." };
      }
    } else if (!session) {
      return { ...decision, allowed: false, reason: "There is no active session in this server. Ask someone with voice access to use /join." };
    }
  }
  return { ...decision, allowed: true };
}

// Visibility must be selected before Discord acknowledges the interaction.
// Denials are always private, even for commands with public success replies.
async function acknowledgeCommand(interaction, decision, limiter) {
  if (!decision.allowed) {
    await interaction.reply({ content: decision.reason, flags: MessageFlags.Ephemeral });
    return false;
  }
  if (!decision.operator && !limiter.allow(interaction.guildId, interaction.user.id)) {
    await interaction.reply({ content: "Please wait a moment before using another bot command.", flags: MessageFlags.Ephemeral });
    return false;
  }
  await interaction.deferReply(decision.private ? { flags: MessageFlags.Ephemeral } : {});
  return true;
}

function validId(id) { return typeof id === "string" && /^\d{17,20}$/.test(id); }
function grantKey(guildId, userId) { return `${guildId}:${userId}`; }

class AccessStore {
  constructor(file, logger = console) {
    this.file = path.resolve(file);
    this.logger = logger;
    this.grants = new Map();
    this.loadError = false;
    this.load();
  }

  load() {
    try {
      const stat = fs.statSync(this.file);
      if (!stat.isFile() || stat.size > MAX_FILE_BYTES) throw new Error("Invalid access file size.");
      const data = JSON.parse(fs.readFileSync(this.file, "utf8"));
      if (data.version !== 1 || !Array.isArray(data.grants) || data.grants.length > MAX_GRANTS) {
        throw new Error("Invalid access file schema.");
      }
      const loaded = new Map();
      const guildCounts = new Map();
      for (const entry of data.grants) {
        if (!entry || !validId(entry.guildId) || !validId(entry.userId) ||
            !Array.isArray(entry.categories) || !entry.categories.length ||
            entry.categories.length > GRANT_CATEGORIES.length ||
            !entry.categories.every(c => GRANT_CATEGORIES.includes(c)) ||
            new Set(entry.categories).size !== entry.categories.length) throw new Error("Invalid permission entry.");
        const key = grantKey(entry.guildId, entry.userId);
        if (loaded.has(key)) throw new Error("Duplicate permission entry.");
        const count = (guildCounts.get(entry.guildId) ?? 0) + 1;
        if (count > MAX_GUILD_GRANTS) throw new Error("Too many grants in one server.");
        guildCounts.set(entry.guildId, count);
        loaded.set(key, { guildId: entry.guildId, userId: entry.userId, categories: [...entry.categories] });
      }
      this.grants = loaded;
    } catch (error) {
      if (error.code === "ENOENT") return;
      // Fail closed without breaking music or operator access. Do not overwrite
      // a damaged permissions file: an operator must repair or remove it first.
      this.grants.clear();
      this.loadError = true;
      this.logger.warn("Access permissions could not be loaded; delegated access is disabled:", error.message);
    }
  }

  has(guildId, userId, category) {
    return !this.loadError && !!this.grants.get(grantKey(guildId, userId))?.categories.includes(category);
  }

  list(guildId) {
    return [...this.grants.values()].filter(entry => entry.guildId === guildId)
      .sort((a, b) => a.userId.localeCompare(b.userId))
      .map(entry => ({ ...entry, categories: [...entry.categories] }));
  }

  validate(guildId, userId, category, allowAll = false) {
    if (this.loadError) throw new Error("The access file could not be loaded. Repair or remove it and restart the bot.");
    if (!validId(guildId) || !validId(userId)) throw new Error("Invalid server or user ID.");
    if (!GRANT_CATEGORIES.includes(category) && !(allowAll && category === "all")) throw new Error("Invalid permission category.");
    if (isAuthorized(userId)) throw new Error("This user is a trusted operator; their access cannot be changed here.");
  }

  save(next) {
    let temporary;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      temporary = `${this.file}.${randomUUID()}.tmp`;
      const content = JSON.stringify({ version: 1, grants: [...next.values()] }, null, 2) + "\n";
      if (Buffer.byteLength(content) > MAX_FILE_BYTES) throw new Error("Access file limit reached.");
      fs.writeFileSync(temporary, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
      fs.renameSync(temporary, this.file);
      this.grants = next; // In-memory permissions change only after a successful write.
    } catch (error) {
      if (temporary) {
        try { fs.unlinkSync(temporary); } catch {}
      }
      this.logger.warn("Could not save access permissions:", error.message);
      throw new Error("Could not save permissions to disk; no changes were applied.");
    }
  }

  grant(guildId, userId, category) {
    this.validate(guildId, userId, category);
    const key = grantKey(guildId, userId);
    const existing = this.grants.get(key);
    if (existing?.categories.includes(category)) return false;
    if (!existing && (this.grants.size >= MAX_GRANTS || this.list(guildId).length >= MAX_GUILD_GRANTS)) {
      throw new Error("Permission limit reached. Revoke an existing user's access first.");
    }
    const next = new Map(this.grants);
    next.set(key, { guildId, userId, categories: [...(existing?.categories ?? []), category] });
    this.save(next);
    return true;
  }

  revoke(guildId, userId, category) {
    this.validate(guildId, userId, category, true);
    const key = grantKey(guildId, userId);
    const existing = this.grants.get(key);
    if (!existing || (category !== "all" && !existing.categories.includes(category))) return false;
    const categories = category === "all" ? [] : existing.categories.filter(c => c !== category);
    const next = new Map(this.grants);
    if (categories.length) next.set(key, { guildId, userId, categories });
    else next.delete(key);
    this.save(next);
    return true;
  }
}

// A small, event-driven public command cooldown: no intervals or background tasks.
class PublicCommandLimiter {
  constructor({ userMs = 3000, guildMs = 1000, maxEntries = 500 } = {}) {
    this.userMs = userMs;
    this.guildMs = guildMs;
    this.maxEntries = maxEntries;
    this.recent = new Map();
  }

  allow(guildId, userId, now = Date.now()) {
    const user = `user:${userId}`;
    const guild = `guild:${guildId}`;
    if (now - (this.recent.get(user) ?? -Infinity) < this.userMs ||
        now - (this.recent.get(guild) ?? -Infinity) < this.guildMs) return false;
    for (const key of [user, guild]) {
      this.recent.delete(key);
      this.recent.set(key, now);
    }
    while (this.recent.size > this.maxEntries) this.recent.delete(this.recent.keys().next().value);
    return true;
  }
}

module.exports = { AccessStore, PublicCommandLimiter, GRANT_CATEGORIES, CATEGORY_LABELS, commandCategory, interactionCategory, canUse, authorizeInteraction, acknowledgeCommand, isAuthorized };
