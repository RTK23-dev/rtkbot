const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EmbedBuilder } = require("discord.js");
const { trackLabel, sessionOverview, statusDetails, playbackProgress } = require("../presentation");

function session(i = 1) {
  return {
    guildId: String(i).repeat(18),
    channelId: "123456789012345678",
    channel: { guild: { name: "G".repeat(250) } },
    mode: "music",
    currentTrack: { name: "01 - " + "T".repeat(250) + ".ogg", durationMs: 240_000 },
    voiceStatus: "ready",
    playbackStatus: "playing",
    elapsedMs: 30_000,
    voicePing: { ws: 10, udp: null },
    retryCount: 1,
    audioErrors: 2,
    tracksStarted: 3,
    queue: ["track"],
    createdAt: 1234567890000,
    lastVoiceIssue: "Voice handshake timed out",
  };
}
test("10 maximum configured sessions fit within Discord embed limits", () => {
  const fields = Array.from({ length: 10 }, (_, i) => sessionOverview(session(i + 1)));
  const embed = new EmbedBuilder().setTitle("Active voice sessions").setDescription("10/10").addFields(fields).toJSON();
  assert.equal(embed.fields.length, 10);
  const length = embed.title.length + embed.description.length + fields.reduce((sum, f) => sum + f.name.length + f.value.length, 0);
  assert.ok(length < 5800); // Leave room for footer.
  assert.ok(fields.every(f => f.value.length <= 1024));
});
test("status reports available ping, counters and previous disconnect even without a session", () => {
  assert.match(statusDetails(session())[0].value, /WS 10 ms · UDP —/);
  assert.equal(statusDetails(session()).find(f => f.name === "Audio failures").value, "2");
  assert.match(statusDetails(null, { reason: "Voice retry limit reached", at: 1234567890000 })[0].value, /Voice retry limit reached/);
  assert.match(playbackProgress(session()), /0:30 \/ ~4:00/);
  assert.equal(trackLabel(null), "None");
});
