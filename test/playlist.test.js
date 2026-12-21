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
