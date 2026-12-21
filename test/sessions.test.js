const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const voice = require("@discordjs/voice");
const { VoiceSessions } = require("../sessions");
const { AudioPlayerStatus: Audio, VoiceConnectionStatus: Voice, VoiceConnectionDisconnectReason: Reason } = voice;

const channel = (guildId, id = guildId + "-voice") => ({ id, guild: { id: guildId, voiceAdapterCreator() {} } });
const tracks = ["01 - First.ogg", "02 - Second.ogg", "03 - Third.ogg"].map(name => ({ name, path: __filename }));
const logger = { log() {}, warn() {} };

class Connection extends EventEmitter {
  constructor(config) { super(); this.joinConfig = { ...config }; this.state = { status: Voice.Signalling }; }
  change(status, extra = {}) {
    const old = this.state;
    this.state = { ...old, status, ...extra };
    this.emit("stateChange", old, this.state);
  }
  subscribe(player) {
    this.state.subscription = { player, unsubscribe: () => { delete this.state.subscription; } };
  }
  destroy() { this.change(Voice.Destroyed); }
  rejoin(config) { Object.assign(this.joinConfig, config); this.change(Voice.Signalling); return true; }
}
class Player extends EventEmitter {
  constructor() { super(); this.state = { status: Audio.Idle }; }
  play(resource) { this.state = { status: Audio.Playing, resource }; }
  stop() { this.state = { status: Audio.Idle }; this.emit(Audio.Idle); return true; }
  finish() { this.state.resource.playbackDuration = 100; this.stop(); }
  pause() { if (this.state.status !== Audio.Playing) return false; this.state.status = Audio.Paused; return true; }
  unpause() { if (this.state.status !== Audio.Paused) return false; this.state.status = Audio.Playing; return true; }
  fail() {
    const resource = this.state.resource;
    const error = Object.assign(new Error("broken audio"), { resource });
    this.emit("error", error);
    this.stop();
  }
}

function setup(t, overrides = {}) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const connections = [];
  const players = [];
  const api = {
    ...voice,
    joinVoiceChannel(config) { const connection = new Connection(config); connections.push(connection); return connection; },
    createAudioPlayer() { const player = new Player(); players.push(player); return player; },
    createAudioResource(input, options) {
      assert.equal(options.inputType, voice.StreamType.OggOpus);
      assert.equal(options.inlineVolume, undefined);
      input.on("error", () => {});
      return { metadata: options.metadata, playStream: new PassThrough(), playbackDuration: 0 };
    },
  };
  const manager = new VoiceSessions({ tracks, api, logger, ...overrides });
  t.after(() => manager.shutdown());
  const ready = s => { s.connection.change(Voice.Ready); t.mock.timers.tick(1); };
  return { manager, connections, players, ready };
}

test("independent music streams, wraparound, pause and leave are per-server", t => {
  const { manager, ready, connections } = setup(t);
  const a = manager.start(channel("a"));
  const b = manager.start(channel("b"));
  ready(a); ready(b);
  assert.equal(a.currentTrackName, tracks[0].name);
  assert.equal(b.currentTrackName, tracks[0].name);
  assert.notEqual(a.player, b.player);
  assert.notEqual(a.resource.metadata.input, b.resource.metadata.input);
  a.player.finish(); t.mock.timers.tick(300);
  assert.equal(a.currentTrackName, tracks[1].name);
  assert.equal(b.currentTrackName, tracks[0].name);
  a.skip(); t.mock.timers.tick(1);
  assert.equal(a.currentTrackName, tracks[2].name);
  a.player.finish(); t.mock.timers.tick(300);
  assert.equal(a.currentTrackName, tracks[0].name);
  assert.equal(a.player.pause(), true);
  assert.equal(b.player.state.status, Audio.Playing);
  assert.equal(a.player.unpause(), true);
  manager.leave("a");
  assert.equal(connections[0].state.status, Voice.Destroyed);
  assert.equal(b.currentTrackName, tracks[0].name);
  assert.equal(manager.get("a"), undefined);
});

test("session cap, idempotent join, idle mode has no player and can switch to music", t => {
  const { manager, connections, players, ready } = setup(t);
  const a = manager.start(channel("a"));
  const b = manager.start(channel("b"), "idle");
  assert.equal(b.player, null);
  assert.equal(players.length, 1);
  assert.equal(manager.start(channel("a")), a);
  assert.equal(connections.length, 2);
  assert.throws(() => manager.start(channel("c")), /limit/);
  ready(b);
  manager.start(channel("b"), "music"); t.mock.timers.tick(1);
  assert.equal(b.currentTrackName, tracks[0].name);
  manager.start(channel("b"), "idle");
  assert.equal(b.player, null);
  assert.equal(b.resource, null);
  assert.equal(connections.length, 2);
  manager.leave("a");
  assert.ok(manager.start(channel("c")));
});

test("signalling and connecting do not cause immediate rejoin; readiness cancels watchdog", t => {
  const { manager, connections, ready } = setup(t);
  const a = manager.start(channel("a"));
  a.connection.change(Voice.Connecting);
  t.mock.timers.tick(30_000);
  assert.equal(connections.length, 1);
  ready(a);
  t.mock.timers.tick(60_000);
  assert.equal(connections.length, 1);
  assert.equal(a.currentTrackName, tracks[0].name);
});

test("a timed-out handshake retries after backoff; leave cancels pending retry", t => {
  const { manager, connections } = setup(t);
  const a = manager.start(channel("a"));
  const old = a.connection;
  t.mock.timers.tick(45_000);
  assert.equal(a.connection, null);
  assert.equal(old.state.status, Voice.Destroyed);
  t.mock.timers.tick(9_999);
  assert.equal(connections.length, 1);
  t.mock.timers.tick(1);
  assert.equal(connections.length, 2);
  old.change(Voice.Ready);
  assert.equal(a.ready, false);
  manager.leave("a");
  t.mock.timers.tick(300_000);
  assert.equal(connections.length, 2);
});

test("4014 recovery may succeed naturally, but persistent 4014 never rejoins", t => {
  const { manager, connections, ready } = setup(t);
  const a = manager.start(channel("a"));
  ready(a);
  a.connection.change(Voice.Disconnected, { reason: Reason.WebSocketClose, closeCode: 4014 });
  t.mock.timers.tick(5_000);
  a.connection.change(Voice.Connecting);
  ready(a);
  t.mock.timers.tick(10_000);
  assert.equal(connections.length, 1);
  a.connection.change(Voice.Disconnected, { reason: Reason.WebSocketClose, closeCode: 4014 });
  t.mock.timers.tick(10_000);
  assert.equal(manager.get("a"), undefined);
  t.mock.timers.tick(60_000);
  assert.equal(connections.length, 1);
});

test("repeated rapid reconnects stop instead of looping forever", t => {
  const { manager, connections, ready } = setup(t);
  const a = manager.start(channel("a"));
  ready(a);
  for (let i = 0; i < 4 && a.connection; i++) {
    a.connection.change(Voice.Signalling);
    if (a.connection) ready(a);
  }
  assert.equal(manager.get("a"), undefined);
  assert.equal(connections.length, 1);
});

test("audio errors advance with delay and stop after every track fails", t => {
  const { manager, ready } = setup(t);
  const a = manager.start(channel("a"));
  ready(a);
  for (const track of tracks) {
    assert.equal(a.currentTrackName, track.name);
    a.player.fail();
    t.mock.timers.tick(1_999);
    assert.equal(a.resource, null);
    t.mock.timers.tick(1);
  }
  assert.equal(a.blocked, true);
  t.mock.timers.tick(60_000);
  assert.equal(a.currentTrackName, null);
  manager.reload(tracks);
  t.mock.timers.tick(1);
  assert.equal(a.currentTrackName, tracks[0].name);
});

test("reload preserves active streams and resolves the next index by name", t => {
  const { manager, ready } = setup(t);
  const a = manager.start(channel("a"));
  const b = manager.start(channel("b"));
  ready(a); ready(b);
  a.skip(); t.mock.timers.tick(1);
  const current = a.resource;
  manager.reload([tracks[1], tracks[2]]);
  assert.equal(a.resource, current);
  assert.equal(a.currentTrackIndex, 0);
  assert.equal(b.currentTrackIndex, -1);
  a.player.finish(); b.player.finish(); t.mock.timers.tick(300);
  assert.equal(a.currentTrackName, tracks[2].name);
  assert.equal(b.currentTrackName, tracks[1].name);
});

test("retry limit frees the slot and shutdown cancels all work", t => {
  const { manager, connections } = setup(t, { timing: { maxRetries: 2, ready: 10, retry: 10, retryMax: 20, maxFlaps: 20 } });
  manager.start(channel("a"));
  for (let i = 0; i < 10; i++) t.mock.timers.tick(20);
  assert.equal(connections.length, 3);
  assert.equal(manager.get("a"), undefined);
  manager.start(channel("b"));
  manager.shutdown();
  t.mock.timers.tick(100_000);
  assert.equal(manager.sessions.size, 0);
  assert.equal(connections.length, 4);
  assert.throws(() => manager.start(channel("a")), /shutting down/);
});

test("queue plays in FIFO order and resumes the original sequential cursor in only that server", t => {
  const { manager, ready, connections } = setup(t);
  const a = manager.start(channel("a"));
  const b = manager.start(channel("b"));
  ready(a); ready(b);
  assert.equal(a.queueTrack(tracks[2].name), 1);
  assert.equal(a.queueTrack(tracks[0].name), 2);
  assert.equal(a.upcomingTrack, tracks[2]);
  a.player.finish(); t.mock.timers.tick(300);
  assert.equal(a.currentTrackName, tracks[2].name);
  assert.equal(a.lastTrackName, tracks[0].name);
  a.skip(); t.mock.timers.tick(1);
  assert.equal(a.currentTrackName, tracks[0].name);
  a.player.finish(); t.mock.timers.tick(300);
  assert.equal(a.currentTrackName, tracks[1].name);
  assert.equal(b.currentTrackName, tracks[0].name);
  assert.equal(connections.length, 2);
});

test("play and replay reuse the player and preserve the queue; explicit play advances the normal cursor", t => {
  const { manager, ready, connections, players } = setup(t);
  const a = manager.start(channel("a"));
  ready(a);
  const oldStream = a.resource.metadata.input;
  a.queueTrack(tracks[1].name);
  a.player.pause();
  assert.equal(a.playNow(tracks[2].name), true);
  t.mock.timers.tick(1);
  assert.equal(oldStream.destroyed, true);
  assert.equal(a.currentTrackName, tracks[2].name);
  assert.equal(a.lastTrackName, tracks[2].name);
  assert.equal(a.queue.length, 1);
  a.player.finish(); t.mock.timers.tick(300);
  assert.equal(a.currentTrackName, tracks[1].name);
  assert.equal(a.replay(), true);
  t.mock.timers.tick(1);
  assert.equal(a.currentTrackName, tracks[1].name);
  assert.equal(a.lastTrackName, tracks[2].name);
  a.player.finish(); t.mock.timers.tick(300);
  assert.equal(a.currentTrackName, tracks[0].name);
  assert.equal(connections.length, 1);
  assert.equal(players.length, 1);
  assert.equal(a.tracksStarted, 5);
});

test("selection during signalling waits for ready and doesn't create another connection", t => {
  const { manager, ready, connections } = setup(t);
  const a = manager.start(channel("a"));
  assert.equal(a.playNow(tracks[2].name), true);
  assert.equal(a.currentTrackName, null);
  t.mock.timers.tick(500);
  assert.equal(a.resource, null);
  assert.equal(connections.length, 1);
  ready(a);
  assert.equal(a.currentTrackName, tracks[2].name);
});

test("queue limit, removal, clear, reload, and idle clean up requests", t => {
  const { manager, ready } = setup(t);
  const a = manager.start(channel("a"));
  ready(a);
  for (let i = 0; i < 10; i++) a.queueTrack(tracks[i % 2].name);
  assert.throws(() => a.queueTrack(tracks[1].name), /full/);
  assert.equal(a.removeQueued(2), tracks[1].name);
  assert.equal(a.removeQueued(0), null);
  assert.equal(a.removeQueued(100), null);
  const current = a.resource;
  manager.reload([tracks[0], tracks[2]]);
  assert.equal(a.queue.length, 5);
  assert.equal(a.resource, current);
  assert.equal(a.clearQueue(), 5);
  assert.equal(a.resource, current);
  a.queueTrack(tracks[2].name);
  manager.start(channel("a"), "idle");
  assert.equal(a.queue.length, 0);
  assert.equal(a.player, null);
  assert.equal(a.pendingTrack, null);
  assert.throws(() => a.queueTrack(tracks[0].name), /Start a music session/);
});

test("removed pending tracks are discarded without losing other queued tracks", t => {
  const { manager, ready } = setup(t);
  const a = manager.start(channel("a"));
  a.playNow(tracks[2].name);
  a.queueTrack(tracks[1].name);
  manager.reload([tracks[0], tracks[1]]);
  assert.equal(a.pendingTrack, null);
  ready(a);
  assert.equal(a.currentTrackName, tracks[1].name);
});

test("duplicate queue failures do not stop playback before all distinct files fail", t => {
  const { manager, ready } = setup(t);
  const a = manager.start(channel("a"));
  ready(a);
  for (let i = 0; i < 3; i++) a.queueTrack(tracks[0].name);
  for (let i = 0; i < 4; i++) {
    assert.equal(a.currentTrackName, tracks[0].name);
    a.player.fail();
    t.mock.timers.tick(2000);
    assert.equal(a.blocked, false);
  }
  assert.equal(a.currentTrackName, tracks[1].name);
  a.player.fail(); t.mock.timers.tick(2000);
  assert.equal(a.currentTrackName, tracks[2].name);
  a.player.fail(); t.mock.timers.tick(2000);
  assert.equal(a.blocked, true);
  assert.equal(a.audioErrors, 6);
  assert.equal(a.playNow(tracks[1].name), true);
  t.mock.timers.tick(1);
  assert.equal(a.currentTrackName, tracks[1].name);
});

test("diagnostics record voice retry counters, close reasons and bounded history", t => {
  const { manager, ready } = setup(t);
  const a = manager.start(channel("a"));
  t.mock.timers.tick(45_000);
  assert.equal(a.retryCount, 1);
  assert.equal(a.lastVoiceIssue, "Voice handshake timed out");
  assert.equal(a.voiceStatus, "retrying");
  t.mock.timers.tick(10_000);
  ready(a);
  a.connection.ping = { ws: 25, udp: 30 };
  assert.deepEqual(a.voicePing, { ws: 25, udp: 30 });
  a.connection.change(Voice.Disconnected, { reason: Reason.WebSocketClose, closeCode: 4014 });
  t.mock.timers.tick(10_000);
  assert.equal(manager.get("a"), undefined);
  assert.match(manager.lastEnd("a").reason, /4014/);
  const restarted = manager.start(channel("a"));
  assert.equal(manager.lastEnd("a"), undefined);
  assert.equal(restarted.retryCount, 0);
  manager.leave("a");
  for (let i = 0; i < 25; i++) {
    manager.start(channel("guild" + i), "idle");
    manager.leave("guild" + i);
  }
  assert.equal(manager.endHistory.size, 20);
  assert.equal(manager.lastEnd("guild0"), undefined);
  assert.equal(manager.lastEnd("guild24").reason, "Stopped by /leave");
});
