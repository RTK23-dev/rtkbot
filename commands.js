const { ApplicationIntegrationType, ChannelType, InteractionContextType, SlashCommandBuilder } = require("discord.js");

const AUTHORIZED_USER_IDS = new Set([
  "1523754829611008148",
  "1503029785314459769",
]);

function isAuthorized(userId) { return AUTHORIZED_USER_IDS.has(userId); }

function buildCommands() {
  return [
    new SlashCommandBuilder()
      .setName("join")
      .setDescription("Play the playlist in your voice channel or a selected channel.")
      .addChannelOption(option => option.setName("channel").setDescription("Voice channel in this server.")
        .addChannelTypes(ChannelType.GuildVoice).setRequired(false)),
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

module.exports = { buildCommands, isAuthorized, selectVoiceChannel };
