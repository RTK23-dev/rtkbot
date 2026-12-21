const { ApplicationIntegrationType, ChannelType, InteractionContextType, SlashCommandBuilder } = require("discord.js");

const { GRANT_CATEGORIES, CATEGORY_LABELS, isAuthorized, authorizeInteraction } = require("./access");

function trackOption(option) {
  return option.setName("track").setDescription("Choose a local song by name or playlist number.")
    .setRequired(true).setMaxLength(100).setAutocomplete(true);
}

function canAutocomplete(interaction, store, session) {
  // Authorization is checked here as well as on actual command execution.
  if (!interaction.inGuild() ||
      !(interaction.commandName === "play" ||
        (interaction.commandName === "queue" && interaction.options.getSubcommand(false) === "add")) ||
      interaction.options.getFocused(true).name !== "track") return false;
  return authorizeInteraction(interaction, store, session).allowed;
}

function accessUser(option) {
  return option.setName("user").setDescription("Server member to manage.").setRequired(true);
}
function accessCategory(option, revokeAll = false) {
  const choices = GRANT_CATEGORIES.map(category => ({ name: CATEGORY_LABELS[category], value: category }));
  if (revokeAll) choices.push({ name: "All delegated access", value: "all" });
  return option.setName("category").setDescription("Command category.").setRequired(true).addChoices(choices);
}

function buildCommands() {
  return [
    new SlashCommandBuilder()
      .setName("access")
      .setDescription("Privately grant, revoke, or list server command permissions (operators only).")
      .addSubcommand(sub => sub.setName("grant").setDescription("Grant one category to a member in this server.")
        .addUserOption(accessUser).addStringOption(option => accessCategory(option)))
      .addSubcommand(sub => sub.setName("revoke").setDescription("Revoke a category or all delegated permissions.")
        .addStringOption(option => accessCategory(option, true))
        .addUserOption(option => option.setName("user").setDescription("Member to revoke.").setRequired(false))
        .addStringOption(option => option.setName("user_id").setDescription("User ID instead of a member (e.g. someone who left).").setMinLength(17).setMaxLength(20).setRequired(false)))
      .addSubcommand(sub => sub.setName("list").setDescription("List current server permissions privately.")
        .addIntegerOption(option => option.setName("page").setDescription("Permission list page.").setMinValue(1))),
    new SlashCommandBuilder()
      .setName("join")
      .setDescription("Play the playlist in your voice channel or a selected channel.")
      .addChannelOption(option => option.setName("channel").setDescription("Voice channel in this server.")
        .addChannelTypes(ChannelType.GuildVoice).setRequired(false)),
    new SlashCommandBuilder()
      .setName("play")
      .setDescription("Play a specific local song in this server's music session.")
      .addStringOption(trackOption),
    new SlashCommandBuilder()
      .setName("replay")
      .setDescription("Restart the current song in this server."),
    new SlashCommandBuilder()
      .setName("queue")
      .setDescription("Manage this server's upcoming songs.")
      .addSubcommand(sub => sub.setName("add").setDescription("Queue a song to play next.").addStringOption(trackOption))
      .addSubcommand(sub => sub.setName("list").setDescription("View queued songs."))
      .addSubcommand(sub => sub.setName("remove").setDescription("Remove a queued song by position.")
        .addIntegerOption(option => option.setName("position").setDescription("Queue position.").setMinValue(1).setMaxValue(10).setRequired(true)))
      .addSubcommand(sub => sub.setName("clear").setDescription("Clear queued songs without stopping the current track.")),
    new SlashCommandBuilder()
      .setName("sessions")
      .setDescription("View active music and idle voice sessions across servers."),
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
      .setDescription("Join a voice channel without playing music.")
      .addChannelOption(option => option.setName("channel").setDescription("Voice channel in this server.")
        .addChannelTypes(ChannelType.GuildVoice).setRequired(false)),
    new SlashCommandBuilder()
      .setName("eval")
      .setDescription("Evaluate JavaScript (trusted operators only).")
      .addStringOption((option) => option.setName("code").setDescription("JavaScript to execute.").setRequired(true).setMaxLength(1800)),
  ].map(command => command.setContexts(InteractionContextType.Guild).setIntegrationTypes(ApplicationIntegrationType.GuildInstall).toJSON());
}

function selectVoiceChannel(interaction, mode, homeChannel) {
  const selected = interaction.options.getChannel("channel");
  const memberChannel = interaction.guild.voiceStates.cache.get(interaction.user.id)?.channel;
  const channel = selected ?? memberChannel ??
    (mode === "music" && homeChannel?.guild.id === interaction.guildId ? homeChannel : null);
  if (!channel || channel.type !== ChannelType.GuildVoice || channel.guild.id !== interaction.guildId) {
    throw new Error("Join a regular voice channel in this server or select one using the channel option.");
  }
  if (!channel.joinable || (mode === "music" && !channel.speakable)) {
    throw new Error("I need View Channel, Connect and (for music) Speak permissions, and room in that voice channel.");
  }
  return channel;
}

module.exports = { buildCommands, isAuthorized, canAutocomplete, selectVoiceChannel };
