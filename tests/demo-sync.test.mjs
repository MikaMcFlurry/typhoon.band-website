import test from "node:test";
import assert from "node:assert/strict";
import { parseFolder, processBatch, songKey, sourceFor, download } from "../src/app/api/demo-sync/drive.ts";

const source = { folder: "folder", owner: "owner" };
const row = ["exampleDriveFileId01", ["folder"], "  Yeni Şarkı mit vocal.mp3 ", "audio/mpeg",
  null, null, null, null, null, Date.UTC(2027, 0), Date.UTC(2027, 0), null, null, 100, [[1, "owner"]]];
function parse(changes = {}, next = null) {
  const data = JSON.stringify([[Object.assign([...row], changes)], next]).replaceAll("[", "\\x5b");
  return parseFolder("window['_DRIVE_ivd'] = '" + data + "';", source, 100);
}

test("untrusted triggers cannot supply a Drive source", () => {
  for (const header of [null, "", "Bearer x", "Bearer " + "1".repeat(64) + ".folder.owner"]) {
    assert.equal(sourceFor(header), null);
  }
});
test("new named and extensionless MP3s, Turkish spelling and stable keys", () => {
  assert.equal(parse()[0].title, "Yeni Şarkı");
  assert.equal(parse({2: "Yarım"})[0].title, "Yarım");
  assert.equal(songKey("ÇILGIN"), songKey("cilgin"));
  assert.equal(songKey("İyi Günler"), "iyi-gunler");
});
test("exclude earlier tracks, foreign uploaders, other formats and invalid sizes", () => {
  for (const changes of [{9: Date.UTC(2026, 9)}, {14: [[1, "other"]]}, {3: "text/html"},
    {13: 0}, {13: 101}, {2: "<markup>"}, {2: "🎸.mp3"}, {2: " " }]) assert.deepEqual(parse(changes), []);
  assert.equal(parse({13: 99}).length, 1);
  assert.equal(parse({13: 100}).length, 1);
});
test("fail closed on changed schema, wrong parent, partial folder and bad IDs", () => {
  for (const changes of [{0: "../path"}, {1: ["another"]}, {14: null}, {13: "100"}]) {
    assert.throws(() => parse(changes));
  }
  assert.throws(() => parse({}, "next"));
  assert.throws(() => parseFolder("<html>login</html>", source, 100));
});
test("reject a non-MP3 served with an audio MIME type", async (t) => {
  t.mock.method(global, "fetch", async () => new Response(new Uint8Array(100),
    { headers: { "content-type": "audio/mpeg", "content-length": "100" } }));
  await assert.rejects(download(parse()[0]), /Invalid MP3/);
});

test("failed downloads do not block later files and still fail the run", async () => {
  const files = [1, 2, 3, 4, 5].map(id => ({ id }));
  const imported = [];
  const run = hour => processBatch(files, async ({ id }) => {
    if (id <= 3) throw Error("unavailable");
    imported.push(id);
  }, hour);
  await assert.rejects(run(0), /Incomplete/);
  await assert.rejects(run(1), /Incomplete/);
  assert.deepEqual(imported, [4, 5]);
  await assert.rejects(processBatch(files.slice(2), async ({ id }) => {
    if (id === 3) throw Error("bad file");
    imported.push(id);
  }), /Incomplete/);
  assert.deepEqual(imported, [4, 5, 4, 5]);
});
