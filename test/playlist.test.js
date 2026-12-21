const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { validateTrack, discoverTracks, displayTrackName } = require("../playlist");

function fixture() {
  const bytes = Buffer.alloc(128);
  bytes.write("OggS");
  bytes[26] = 1;
  bytes[27] = 19;
  bytes.write("OpusHead", 28);
  bytes[36] = 1;
  bytes[37] = 2;
  return bytes;
}
test("discover validates headers, ignores non-ogg and subdirectories and sorts naturally", t => {
  const dir = fs.mkdtempSync(path.join(__dirname, ".rtk-audio-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const name of ["10 - Ten.ogg", "02 - Two.OGG", "1 - One.ogg", "ignore.mp3"]) fs.writeFileSync(path.join(dir, name), fixture());
  fs.writeFileSync(path.join(dir, "broken.ogg"), Buffer.alloc(128));
  fs.mkdirSync(path.join(dir, "nested"));
  const { tracks, invalidTrackCount } = discoverTracks(dir, { log() {}, error() {} });
  assert.deepEqual(tracks.map(t => t.name), ["1 - One.ogg", "02 - Two.OGG", "10 - Ten.ogg"]);
  assert.equal(invalidTrackCount, 1);
  assert.equal(validateTrack(tracks[0].path), 128);
  assert.equal(displayTrackName("02 - AUR - Tu Hai Kahan.ogg"), "AUR - Tu Hai Kahan");
});

const { inspectTrack, resolveTrack, trackChoices, formatTime, progressText } = require("../playlist");

test("duration comes from a matching complete EOS page with pre-skip and otherwise stays unknown", t => {
  const dir = fs.mkdtempSync(path.join(__dirname, ".rtk-audio-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const head = fixture();
  head.writeUInt32LE(123, 14);
  head.writeUInt16LE(312, 38);
  const eos = Buffer.alloc(32);
  eos.write("OggS");
  eos[5] = 4;
  eos.writeBigInt64LE(48_000n * 120n + 312n, 6);
  eos.writeUInt32LE(123, 14);
  eos[26] = 1;
  eos[27] = 4;
  const file = path.join(dir, "valid.ogg");
  // Larger than the initial read buffer. Metadata can use the tail read.
  fs.writeFileSync(file, Buffer.concat([head, Buffer.alloc(90_000), eos]));
  assert.equal(inspectTrack(file).durationMs, 120_000);
  eos.writeUInt32LE(999, 14);
  fs.writeFileSync(file, Buffer.concat([head, eos]));
  assert.equal(inspectTrack(file).durationMs, null);
  eos.writeUInt32LE(123, 14);
  fs.writeFileSync(file, Buffer.concat([head, eos.subarray(0, 30)]));
  assert.equal(inspectTrack(file).durationMs, null);
  fs.writeFileSync(file, head);
  assert.equal(inspectTrack(file).durationMs, null);
});

test("track choice keys survive reload ordering and are bounded; exact ambiguities are rejected", () => {
  const tracks = Array.from({ length: 30 }, (_, i) => ({ name: `${i + 1} - Song ${i + 1}.ogg` }));
  tracks.push({ name: "31 - " + "a".repeat(200) + ".ogg" });
  assert.equal(trackChoices(tracks, "").length, 25);
  const selected = trackChoices(tracks, "song 19")[0];
  assert.equal(resolveTrack(tracks.slice().reverse(), selected.value), tracks[18]);
  assert.equal(resolveTrack(tracks.filter(t => t !== tracks[18]), selected.value), null);
  assert.equal(resolveTrack(tracks, "2"), tracks[1]);
  assert.equal(resolveTrack(tracks, "SONG 2"), tracks[1]);
  assert.equal(resolveTrack(tracks, "02"), tracks[1]);
  assert.equal(resolveTrack([...tracks, { name: "32 - Song 2.ogg" }], "Song 2"), null);
  assert.equal(resolveTrack(tracks, "0"), null);
  assert.equal(resolveTrack(tracks, ""), null);
  const long = trackChoices(tracks, "aaaa")[0];
  assert.ok(long.name.length <= 100 && long.value.length <= 100);
  assert.equal(resolveTrack(tracks, long.value), tracks[30]);
});

test("progress handles unknown duration, time over an hour, and end clamping", () => {
  assert.equal(formatTime(3_661_000), "1:01:01");
  assert.equal(formatTime(null), "—");
  assert.match(progressText(10_000, null), /0:10 elapsed/);
  assert.match(progressText(90_000, 60_000), /1:00 \/ ~1:00/);
  assert.match(progressText(30_000, 60_000), /━━━━━━──────/);
});
