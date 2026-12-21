// On-demand text formatting for embeds, with bounded field lengths.
const { displayTrackName, formatTime, progressText } = require("./playlist");

function trackLabel(track) {
  if (!track) return "None";
  const title = displayTrackName(track.name).slice(0, 120);
  return `${title}${track.durationMs > 0 ? ` · ~${formatTime(track.durationMs)}` : ""}`;
}
function sessionOverview(session) {
  const name = session.channel.guild.name || session.guildId;
  const current = session.currentTrack;
  return {
    name: name.slice(0, 200),
    value: [
      `Server ID: \`${session.guildId}\``,
      `<#${session.channelId}> · ${session.mode === "music" ? "Music" : "Idle"}`,
      `**${session.voiceStatus}** · ${session.playbackStatus}`,
      current ? trackLabel(current) : "No active track",
      `${session.queue.length} queued · ${session.retryCount} retries · ${session.audioErrors} audio errors`,
    ].join("\n"),
    inline: false,
  };
}

function statusDetails(session, lastEnd) {
  if (!session) {
    return lastEnd ? [{
      name: "Last disconnect",
      value: `${lastEnd.reason}\n<t:${Math.floor(lastEnd.at / 1000)}:R>`,
      inline: false,
    }] : [];
  }
  const ping = session.voicePing;
  const pingText = v => Number.isFinite(v) ? `${Math.round(v)} ms` : "—";
  return [
    { name: "Voice ping", value: `WS ${pingText(ping.ws)} · UDP ${pingText(ping.udp)}`, inline: true },
    { name: "Session retries", value: String(session.retryCount), inline: true },
    { name: "Audio failures", value: String(session.audioErrors), inline: true },
    { name: "Tracks started", value: String(session.tracksStarted), inline: true },
    { name: "Queued", value: String(session.queue.length), inline: true },
    { name: "Session age", value: `<t:${Math.floor(session.createdAt / 1000)}:R>`, inline: true },
    ...(session.lastVoiceIssue ? [{ name: "Last voice issue", value: session.lastVoiceIssue, inline: false }] : []),
  ];
}
function playbackProgress(session) {
  return progressText(session.elapsedMs, session.currentTrack?.durationMs);
}

module.exports = { trackLabel, sessionOverview, statusDetails, playbackProgress };
