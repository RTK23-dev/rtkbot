const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { MessageFlags } = require("discord.js");
const { AccessStore, PublicCommandLimiter, commandCategory, authorizeInteraction, acknowledgeCommand, canUse, isAuthorized } = require("../access");
const { canAutocomplete, buildCommands } = require("../commands");

const guild = "1111111111111111111";
const otherGuild = "2222222222222222222";
const user = "3333333333333333333";
const owner = "1523754829611008148";
const operator = "1503029785314459769";
const voice = "4444444444444444444";
const otherVoice = "5555555555555555555";
const logger = { warn() {} };
const session = { channelId: voice };

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(__dirname, ".rtk-audio-access-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "data", "access.json");
  return { store: new AccessStore(file, logger), file, dir };
}

function interaction(name, id = user, options = {}) {
  const { guildId = guild, subcommand = null, channelId = voice, selected = null, inGuild = true } = options;
  const calls = [];
  return {
    user: { id }, commandName: name, guildId, inGuild: () => inGuild,
    guild: { voiceStates: { cache: new Map(channelId ? [[id, { channelId }]] : []) } },
    options: { getSubcommand: () => subcommand, getChannel: () => selected, getFocused: () => ({ name: "track" }) },
    // Administrator permission does not confer bot operator or delegate status.
    memberPermissions: { has: () => true },
    reply: async payload => calls.push(["reply", payload]),
    deferReply: async payload => calls.push(["deferReply", payload]),
    calls,
  };
}

test("every registered command has explicit public, grantable or private policy", () => {
  const policies = {
    access: "operator", eval: "operator", help: "public", idle: "voice",
    join: "voice", leave: "voice", nowplaying: "public", pause: "playback",
    play: "playback", playlist: "public", reload: "operator", replay: "playback",
    resume: "playback", send: "operator", sessions: "operator", skip: "playback",
    status: "operator",
  };
  assert.equal(Object.keys(policies).length + 1, buildCommands().length);
  for (const command of buildCommands()) {
    if (command.name === "queue") continue;
    assert.ok(Object.hasOwn(policies, command.name), `Missing test for ${command.name}`);
    assert.equal(commandCategory(command.name), policies[command.name]);
  }
  assert.equal(commandCategory("queue", "list"), "public");
  for (const action of ["add", "remove", "clear"]) assert.equal(commandCategory("queue", action), "queue");
  assert.equal(commandCategory("future-command"), "operator");
  assert.equal(commandCategory("queue", "future-action"), "operator");
});

test("read-only commands are public; control commands require a grant; operator commands remain private", t => {
  const { store } = fixture(t);
  for (const name of ["help", "playlist", "nowplaying"]) {
    const decision = authorizeInteraction(interaction(name), store, null);
    assert.equal(decision.allowed, true);
    assert.equal(decision.private, false);
  }
  assert.equal(authorizeInteraction(interaction("queue", user, { subcommand: "list" }), store, null).allowed, true);
  assert.equal(authorizeInteraction(interaction("play"), store, session).allowed, false);
  for (const name of ["eval", "send", "status", "sessions", "reload", "access"]) {
    assert.equal(authorizeInteraction(interaction(name), store, session).allowed, false);
    for (const id of [owner, operator]) {
      const decision = authorizeInteraction(interaction(name, id, { channelId: null }), store, null);
      assert.equal(decision.allowed, true);
      assert.equal(decision.private, true);
    }
  }
});

test("grants do not cross guilds, categories, or grant operator privileges", t => {
  const { store } = fixture(t);
  store.grant(guild, user, "playback");
  assert.equal(authorizeInteraction(interaction("play"), store, session).allowed, true);
  assert.equal(authorizeInteraction(interaction("play", user, { guildId: otherGuild }), store, session).allowed, false);
  assert.equal(authorizeInteraction(interaction("queue", user, { subcommand: "add" }), store, session).allowed, false);
  assert.equal(authorizeInteraction(interaction("join"), store, null).allowed, false);
  store.grant(guild, user, "queue");
  store.grant(guild, user, "voice");
  assert.equal(authorizeInteraction(interaction("queue", user, { subcommand: "clear" }), store, session).allowed, true);
  assert.equal(authorizeInteraction(interaction("join"), store, null).allowed, true);
  for (const name of ["access", "eval", "send", "reload", "status", "sessions", "future"]) {
    assert.equal(authorizeInteraction(interaction(name), store, session).allowed, false);
  }
  assert.throws(() => store.grant(guild, user, "operator"), /Invalid permission/);
  assert.throws(() => store.grant(guild, user, "all"), /Invalid permission/);
  assert.equal(canUse(store, null, owner, "operator"), false);
});

test("delegates must be in the voice channel and cannot move an occupied bot", t => {
  const { store } = fixture(t);
  store.grant(guild, user, "playback");
  store.grant(guild, user, "voice");
  assert.equal(authorizeInteraction(interaction("play", user, { channelId: null }), store, session).allowed, false);
  assert.equal(authorizeInteraction(interaction("play", user, { channelId: otherVoice }), store, session).allowed, false);
  assert.equal(authorizeInteraction(interaction("play"), store, null).allowed, false);
  assert.equal(authorizeInteraction(interaction("join", user, { selected: { id: otherVoice } }), store, null).allowed, false);
  assert.equal(authorizeInteraction(interaction("join", user, { channelId: otherVoice }), store, session).allowed, false);
  assert.equal(authorizeInteraction(interaction("idle", user, { selected: { id: voice } }), store, session).allowed, true);
  assert.equal(authorizeInteraction(interaction("leave"), store, session).allowed, true);
  assert.equal(authorizeInteraction(interaction("join", owner, { channelId: null, selected: { id: otherVoice } }), store, session).allowed, true);
});

test("public vs private response flags and denied/cooldown responses are private", async t => {
  const { store } = fixture(t);
  const limiter = { allow: () => true };
  const publicRequest = interaction("playlist");
  assert.equal(await acknowledgeCommand(publicRequest, authorizeInteraction(publicRequest, store, null), limiter), true);
  assert.deepEqual(publicRequest.calls, [["deferReply", {}]]);
  const privateRequest = interaction("access", owner);
  assert.equal(await acknowledgeCommand(privateRequest, authorizeInteraction(privateRequest, store, null), limiter), true);
  assert.deepEqual(privateRequest.calls, [["deferReply", { flags: MessageFlags.Ephemeral }]]);
  const denied = interaction("eval");
  assert.equal(await acknowledgeCommand(denied, authorizeInteraction(denied, store, null), limiter), false);
  assert.equal(denied.calls[0][0], "reply");
  assert.equal(denied.calls[0][1].flags, MessageFlags.Ephemeral);
  const limited = interaction("help");
  assert.equal(await acknowledgeCommand(limited, authorizeInteraction(limited, store, null), { allow: () => false }), false);
  assert.equal(limited.calls[0][1].flags, MessageFlags.Ephemeral);
  store.grant(guild, user, "playback");
  const play = interaction("play");
  await acknowledgeCommand(play, authorizeInteraction(play, store, session), limiter);
  assert.deepEqual(play.calls, [["deferReply", {}]]);
});

test("autocomplete uses the same server, category, and voice access checks", t => {
  const { store } = fixture(t);
  assert.equal(canAutocomplete(interaction("play"), store, session), false);
  store.grant(guild, user, "playback");
  assert.equal(canAutocomplete(interaction("play"), store, session), true);
  assert.equal(canAutocomplete(interaction("play", user, { guildId: otherGuild }), store, session), false);
  assert.equal(canAutocomplete(interaction("play", user, { channelId: otherVoice }), store, session), false);
  assert.equal(canAutocomplete(interaction("queue", user, { subcommand: "add" }), store, session), false);
  store.grant(guild, user, "queue");
  assert.equal(canAutocomplete(interaction("queue", user, { subcommand: "add" }), store, session), true);
  store.revoke(guild, user, "playback");
  assert.equal(canAutocomplete(interaction("play"), store, session), false);
});

test("grant and revoke are durable, idempotent, server-specific and never change operators", t => {
  const { store, file } = fixture(t);
  assert.equal(store.grant(guild, user, "playback"), true);
  assert.equal(store.grant(guild, user, "playback"), false);
  assert.equal(store.grant(guild, user, "queue"), true);
  assert.equal(store.grant(otherGuild, user, "voice"), true);
  const loaded = new AccessStore(file, logger);
  assert.deepEqual(loaded.list(guild)[0].categories, ["playback", "queue"]);
  assert.equal(loaded.has(otherGuild, user, "voice"), true);
  assert.equal(loaded.revoke(guild, user, "playback"), true);
  assert.equal(loaded.revoke(guild, user, "playback"), false);
  assert.equal(loaded.has(guild, user, "queue"), true);
  assert.equal(loaded.revoke(guild, user, "all"), true);
  const final = new AccessStore(file, logger);
  assert.equal(final.list(guild).length, 0);
  assert.equal(final.has(otherGuild, user, "voice"), true);
  assert.throws(() => final.revoke(guild, owner, "all"), /trusted operator/);
  assert.throws(() => final.grant(guild, operator, "voice"), /trusted operator/);
  assert.equal(isAuthorized(owner), true);
  assert.equal(isAuthorized(operator), true);
});

test("corrupt file disables delegation without overwriting permissions or blocking operators", t => {
  const { store, file } = fixture(t);
  store.grant(guild, user, "playback");
  fs.writeFileSync(file, "{bad");
  const broken = new AccessStore(file, logger);
  assert.equal(broken.loadError, true);
  assert.equal(broken.has(guild, user, "playback"), false);
  assert.equal(canUse(broken, guild, owner, "operator"), true);
  assert.equal(canUse(broken, guild, user, "public"), true);
  assert.throws(() => broken.grant(guild, user, "playback"), /could not be loaded/);
  assert.equal(fs.readFileSync(file, "utf8"), "{bad");
});

test("write failure leaves permissions unchanged and does not report success", t => {
  const { store, dir } = fixture(t);
  fs.writeFileSync(path.join(dir, "data"), "parent is not a directory");
  assert.throws(() => store.grant(guild, user, "queue"), /no changes were applied/);
  assert.equal(store.has(guild, user, "queue"), false);
});

test("permission storage is capped per guild and public cooldown stays bounded", t => {
  const { store } = fixture(t);
  for (let i = 0; i < 50; i++) store.grant(guild, String(1000000000000000000n + BigInt(i)), "queue");
  assert.throws(() => store.grant(guild, user, "playback"), /Permission limit/);
  const limiter = new PublicCommandLimiter({ maxEntries: 10 });
  assert.equal(limiter.allow(guild, user, 0), true);
  assert.equal(limiter.allow(guild, user, 2_000), false);
  assert.equal(limiter.allow(guild, "another", 500), false);
  assert.equal(limiter.allow(otherGuild, user, 500), false);
  assert.equal(limiter.allow(guild, user, 3_000), true);
  for (let i = 0; i < 20; i++) limiter.allow("guild" + i, "user" + i, 4_000 + i);
  assert.ok(limiter.recent.size <= 10);
});
