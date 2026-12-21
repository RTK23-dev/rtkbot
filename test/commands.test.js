const { test } = require("node:test");
const assert = require("node:assert/strict");
const { ChannelType, InteractionContextType, ApplicationIntegrationType } = require("discord.js");
const { buildCommands, isAuthorized, selectVoiceChannel } = require("../commands");

const channel = (guildId, id, overrides = {}) => ({
  guild: { id: guildId }, id, type: ChannelType.GuildVoice, joinable: true, speakable: true, ...overrides,
});
function interaction(guildId, memberChannel, selected) {
  return {
    guildId, user: { id: "user" },
    options: { getChannel: () => selected },
    guild: { voiceStates: { cache: new Map([["user", { channel: memberChannel }]]) } },
  };
}
test("all existing slash commands serialize for global guild installation", () => {
  const commands = buildCommands();
  assert.deepEqual(commands.map(c => c.name).sort(), [
    "eval", "help", "idle", "join", "leave", "nowplaying", "pause", "playlist", "reload", "resume", "send", "skip", "status",
  ]);
  for (const command of commands) {
    assert.deepEqual(command.contexts, [InteractionContextType.Guild]);
    assert.deepEqual(command.integration_types, [ApplicationIntegrationType.GuildInstall]);
  }
  for (const name of ["join", "idle"]) {
    const option = commands.find(c => c.name === name).options[0];
    assert.deepEqual(option.channel_types, [ChannelType.GuildVoice]);
    assert.equal(option.required, false);
  }
});
test("only the two authorized IDs may use commands", () => {
  assert.equal(isAuthorized("1523754829611008148"), true);
  assert.equal(isAuthorized("1503029785314459769"), true);
  assert.equal(isAuthorized("some-admin"), false);
  assert.equal(isAuthorized(undefined), false);
});
test("join resolves a selected channel, member channel, or home fallback only in that guild", () => {
  const home = channel("home", "home-voice");
  const member = channel("other", "member-voice");
  const selected = channel("other", "selected-voice");
  assert.equal(selectVoiceChannel(interaction("other", member, selected), "music", home), selected);
  assert.equal(selectVoiceChannel(interaction("other", member), "music", home), member);
  assert.equal(selectVoiceChannel(interaction("home"), "music", home), home);
  assert.throws(() => selectVoiceChannel(interaction("other"), "music", home), /Join a regular voice channel/);
  assert.throws(() => selectVoiceChannel(interaction("other", null, home), "music", home), /Join a regular voice channel/);
  assert.throws(() => selectVoiceChannel(interaction("home"), "idle", home), /Join a regular voice channel/);
});
test("voice permissions and channel types are checked before creating a session", () => {
  const muted = channel("a", "voice", { speakable: false });
  assert.throws(() => selectVoiceChannel(interaction("a", muted), "music"), /permissions/);
  assert.equal(selectVoiceChannel(interaction("a", muted), "idle"), muted);
  assert.throws(() => selectVoiceChannel(interaction("a", channel("a", "full", { joinable: false })), "idle"), /permissions/);
  assert.throws(() => selectVoiceChannel(interaction("a", channel("a", "stage", { type: ChannelType.GuildStageVoice })), "music"), /regular voice channel/);
});
