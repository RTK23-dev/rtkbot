const { test } = require("node:test");
const assert = require("node:assert/strict");
const { ChannelType, InteractionContextType, ApplicationIntegrationType } = require("discord.js");
const { buildCommands, isAuthorized, canAutocomplete, selectVoiceChannel } = require("../commands");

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
    "access", "eval", "help", "idle", "join", "leave", "nowplaying", "pause", "play", "playlist", "queue", "reload", "replay", "resume", "send", "sessions", "skip", "status",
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

test("track autocomplete is registered on play and queue add only", () => {
  const commands = buildCommands();
  const play = commands.find(c => c.name === "play");
  const queue = commands.find(c => c.name === "queue");
  assert.equal(play.options[0].autocomplete, true);
  assert.equal(play.options[0].required, true);
  assert.deepEqual(queue.options.map(o => o.name), ["add", "list", "remove", "clear"]);
  assert.equal(queue.options[0].options[0].autocomplete, true);
  assert.equal(queue.options[2].options[0].max_value, 10);
});

test("autocomplete does not disclose tracks to unauthorized users or outside guilds", () => {
  const make = (id, commandName = "play", subcommand = null, focused = "track", inGuild = true) => ({
    user: { id }, commandName, inGuild: () => inGuild, guildId: "1111111111111111111", guild: { voiceStates: { cache: new Map() } },
    options: { getSubcommand: () => subcommand, getFocused: () => ({ name: focused }) },
  });
  const id = "1523754829611008148";
  assert.equal(canAutocomplete(make(id)), true);
  assert.equal(canAutocomplete(make("1503029785314459769", "queue", "add")), true);
  assert.equal(canAutocomplete(make("other")), false);
  assert.equal(canAutocomplete(make(id, "play", null, "track", false)), false);
  assert.equal(canAutocomplete(make(id, "queue", "list")), false);
  assert.equal(canAutocomplete(make(id, "send")), false);
  assert.equal(canAutocomplete(make(id, "play", null, "unknown")), false);
});

test("access registration has strictly limited categories and no grant-all or operator choice", () => {
  const access = buildCommands().find(c => c.name === "access");
  const grant = access.options.find(o => o.name === "grant");
  const revoke = access.options.find(o => o.name === "revoke");
  assert.deepEqual(grant.options.find(o => o.name === "category").choices.map(c => c.value), ["playback", "queue", "voice"]);
  assert.deepEqual(revoke.options.find(o => o.name === "category").choices.map(c => c.value), ["playback", "queue", "voice", "all"]);
  assert.ok(revoke.options.some(o => o.name === "user_id"));
});
