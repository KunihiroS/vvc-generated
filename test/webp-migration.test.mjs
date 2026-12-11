import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { crc32 } from "node:zlib";
import sharp from "sharp";

const script = fileURLToPath(new URL("../scripts/webp-migration.mjs", import.meta.url));
const site = "https://kunihiros.github.io/vvc-generated/";

function run(cwd, bin, ...args) {
  return spawnSync(bin, args, { cwd, encoding: "utf8" });
}

function git(root, ...args) {
  const result = run(root, "git", ...args);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function fixture(t, branch = "webp-migration-result") {
  const temp = mkdtempSync(join(tmpdir(), "vvc-webp-test-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const root = join(temp, "repo");
  mkdirSync(root);
  git(root, "init", "-q", "-b", branch);
  const put = (path, bytes) => {
    const dst = join(root, path);
    mkdirSync(dirname(dst), { recursive: true });
    writeFileSync(dst, bytes);
  };
  const commit = () => {
    git(root, "add", "--all");
    git(root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture");
    return git(root, "rev-parse", "HEAD");
  };
  const manifest = join(temp, "manifest.json");
  const migrate = (sha, output = manifest) => run(root, process.execPath, script, "--migrate", "--source-sha", sha, "--manifest", output);
  const check = () => run(root, process.execPath, script, "--check");
  return { root, put, commit, migrate, check, manifest };
}

test("migrates a misnamed JPEG and changes only the allowed references", async (t) => {
  const { root, put, commit, migrate, manifest } = fixture(t);
  const path = "slides/2026/12/日本語/deck-image";
  const html = "<!doctype html>\r\n<img src=\"deck-image.png\">\r\n";
  const md = `---\nthumbnailUrl: '${site}${path}.png'\n---\nKeep this prose.\n`;
  const jpeg = await sharp({ create: { width: 13, height: 9, channels: 3, background: "red" } }).jpeg().toBuffer();
  put(`public/${path}.png`, jpeg);
  put(`public/${dirname(path)}/index.html`, html);
  put("src/content/slides/deck.md", md);
  const sha = commit();
  const before = Date.now();
  const result = migrate(sha);
  const after = Date.now();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(join(root, `public/${path}.png`)), false);
  const meta = await sharp(join(root, `public/${path}.webp`)).metadata();
  assert.deepEqual([meta.format, meta.width, meta.height], ["webp", 13, 9]);
  assert.equal(readFileSync(join(root, `public/${dirname(path)}/index.html`), "utf8"), html.replace("deck-image.png", "deck-image.webp"));
  assert.equal(readFileSync(join(root, "src/content/slides/deck.md"), "utf8"), md.replace(`${path}.png`, `${path}.webp`));
  const report = JSON.parse(readFileSync(manifest));
  assert.equal(report.fixedSha, sha);
  assert.match(report.startedAt, /Z$/);
  assert.ok(Date.parse(report.startedAt) >= before && Date.parse(report.startedAt) <= after);
  assert.equal(JSON.parse(result.stdout).startedAt, report.startedAt);
  const [{ sourceFormat, sourceSha256, outputSha256, sourceDimensions, outputDimensions, status }] = report.entries;
  const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
  assert.deepEqual({ sourceFormat, sourceSha256, outputSha256, sourceDimensions, outputDimensions, status }, {
    sourceFormat: "jpeg", sourceSha256: hash(jpeg), outputSha256: hash(readFileSync(join(root, `public/${path}.webp`))),
    sourceDimensions: [13, 9], outputDimensions: [13, 9], status: "converted",
  });
});

const image = (background = "red") => sharp({ create: { width: 13, height: 9, channels: 4, background } });

test("a different fixed SHA refuses to start or write a manifest", async (t) => {
  const f = fixture(t);
  f.put("public/images/photo.png", await image().png().toBuffer());
  f.commit();
  const result = f.migrate("0".repeat(40));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /HEAD does not match/);
  assert.equal(git(f.root, "status", "--porcelain"), "");
  assert.equal(existsSync(f.manifest), false);
});

test("even a correctly pinned checkout on main cannot be migrated", async (t) => {
  const f = fixture(t, "main");
  f.put("public/images/photo.png", await image().png().toBuffer());
  const result = f.migrate(f.commit());
  assert.equal(result.status, 1);
  assert.match(result.stderr, /dedicated branch/);
  assert.equal(git(f.root, "status", "--porcelain"), "");
  assert.equal(existsSync(f.manifest), false);
  assert.equal(f.check().status, 0);
});

test("superseded source is removed without overwriting the verified WebP", async (t) => {
  const f = fixture(t);
  const webp = await image("blue").webp().toBuffer();
  f.put("public/images/photo.jpg", await image().jpeg().toBuffer());
  f.put("public/images/photo.webp", webp);
  const md = `---\nthumbnailUrl: "${site}images/photo.jpg"\n---\n`;
  f.put("src/content/slides/deck.md", md);
  const result = f.migrate(f.commit());
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readFileSync(join(f.root, "public/images/photo.webp")), webp);
  assert.equal(readFileSync(join(f.root, "src/content/slides/deck.md"), "utf8"), md.replace("photo.jpg", "photo.webp"));
  assert.equal(existsSync(join(f.root, "public/images/photo.jpg")), false);
  assert.equal(JSON.parse(readFileSync(f.manifest)).entries[0].status, "superseded");
});

test("collision stops even when an existing WebP is present", async (t) => {
  const f = fixture(t);
  f.put("public/images/photo.png", await image().png().toBuffer());
  f.put("public/images/photo.jpg", await image().jpeg().toBuffer());
  f.put("public/images/photo.webp", await image().webp().toBuffer());
  const result = f.migrate(f.commit());
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Output collision: public\/images\/photo\.webp/);
  assert.equal(git(f.root, "status", "--porcelain"), "");
});

test("a corrupt image after a valid image aborts before any worktree change", async (t) => {
  const f = fixture(t);
  f.put("public/images/a.png", await image().png().toBuffer());
  f.put("public/images/z.png", Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const sha = f.commit();
  const result = f.migrate(sha);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /public\/images\/z\.png/);
  assert.equal(git(f.root, "rev-parse", "HEAD"), sha);
  assert.equal(git(f.root, "status", "--porcelain"), "");
  assert.equal(JSON.parse(readFileSync(f.manifest)).result, "failed");
});

function pngChunk(type, data) {
  const chunk = Buffer.alloc(data.length + 12);
  chunk.writeUInt32BE(data.length);
  chunk.write(type, 4, "ascii");
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return chunk;
}

test("APNG with two frames is rejected without a change", async (t) => {
  const f = fixture(t);
  const png = await image().png().toBuffer();
  const idat = [];
  for (let offset = 8; offset < png.length;) {
    const length = png.readUInt32BE(offset);
    if (png.toString("ascii", offset + 4, offset + 8) === "IDAT") idat.push(png.subarray(offset + 8, offset + 8 + length));
    offset += length + 12;
  }
  const frame = (sequence) => {
    const data = Buffer.alloc(26);
    data.writeUInt32BE(sequence, 0);
    data.writeUInt32BE(13, 4);
    data.writeUInt32BE(9, 8);
    data.writeUInt16BE(1, 20);
    data.writeUInt16BE(10, 22);
    return pngChunk("fcTL", data);
  };
  const format = Buffer.of(0, 0, 0, 2, 0, 0, 0, 0);
  const secondFrame = Buffer.concat([Buffer.of(0, 0, 0, 2), ...idat]);
  const apng = Buffer.concat([png.subarray(0, 33), pngChunk("acTL", format), frame(0), ...idat.map((d) => pngChunk("IDAT", d)), frame(1), pngChunk("fdAT", secondFrame), pngChunk("IEND", Buffer.alloc(0))]);
  f.put("public/images/animation.png", apng);
  const result = f.migrate(f.commit());
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Animated images/);
  assert.equal(git(f.root, "status", "--porcelain"), "");
});

test("identical alpha samples are retained; orientation becomes pixel dimensions", async (t) => {
  const f = fixture(t);
  const rgba = Buffer.from([255, 20, 20, 0, 20, 255, 20, 57, 20, 20, 255, 255]);
  f.put("public/images/alpha.png", await sharp(rgba, { raw: { width: 3, height: 1, channels: 4 } }).png().toBuffer());
  f.put("public/images/rotated.jpg", await image().jpeg().withMetadata({ orientation: 6 }).toBuffer());
  const result = f.migrate(f.commit());
  assert.equal(result.status, 0, result.stderr);
  const pixels = await sharp(join(f.root, "public/images/alpha.webp")).ensureAlpha().raw().toBuffer();
  assert.deepEqual([pixels[3], pixels[7], pixels[11]], [0, 57, 255]);
  const rotated = await sharp(join(f.root, "public/images/rotated.webp")).metadata();
  assert.deepEqual([rotated.width, rotated.height, rotated.orientation], [9, 13, undefined]);
});

test("percent-encoded reference outside the approved slots stops before conversion", async (t) => {
  const f = fixture(t);
  f.put("public/images/日本語.png", await image().png().toBuffer());
  const url = `${site}images/${encodeURIComponent("日本語")}.png`;
  f.put("docs/mockup.html", `<div style="background-image: url('${url}')"></div>`);
  const result = f.migrate(f.commit());
  assert.equal(result.status, 1);
  assert.match(result.stderr, /unsupported=1/);
  assert.equal(git(f.root, "status", "--porcelain"), "");
  const { issues } = JSON.parse(readFileSync(f.manifest));
  assert.deepEqual(issues.unsupported, [{ file: "docs/mockup.html", line: 1, value: url, target: "public/images/日本語.png" }]);
});

const archiveMockup = "docs/mockups/kun-377-archive-designs/index.html";
const mockupImages = [
  "agentic-search-for-context-engineering-f8537dca",
  "claude-code-dynamic-workflows-要約スライド-81ac236a",
  "linear-diffs-読みやすいスライド-26934d45",
  "車載データのプライバシーリスク-保険-第三者利用まで-103495ee",
].map((name) => `slides/2026/05/${name}/deck-image.png`);

const cssPoster = (url) => `<div style="background-image: url('${url}')"></div>`;

test("updates only the four approved mockup image URLs, including repeats and percent-encoding", async (t) => {
  const f = fixture(t);
  const png = await image().png().toBuffer();
  for (const path of mockupImages) f.put(`public/${path}`, png);
  const urls = mockupImages.map((path, i) => `${site}${i % 2 ? encodeURI(path) : path}`);
  const unrelated = '<a href="https://example.org/deck-image.png">Keep this link</a>\r\n';
  const original = urls.concat(urls).map(cssPoster).join("\r\n") + "\r\n" + unrelated;
  f.put(archiveMockup, original);
  const result = f.migrate(f.commit());
  assert.equal(result.status, 0, result.stderr);
  const expected = urls.concat(urls).map((url) => cssPoster(url.replace(/\.png$/, ".webp"))).join("\r\n") + "\r\n" + unrelated;
  assert.equal(readFileSync(join(f.root, archiveMockup), "utf8"), expected);
  f.commit();
  assert.equal(JSON.parse(f.check().stdout).danglingCount, 0);
});

test("a fifth deck reference in the same mockup still stops migration", async (t) => {
  const f = fixture(t);
  const png = await image().png().toBuffer();
  const extra = "slides/2026/05/not-approved/deck-image.png";
  f.put(`public/${mockupImages[0]}`, png);
  f.put(`public/${extra}`, png);
  f.put(archiveMockup, [mockupImages[0], extra].map((p) => cssPoster(`${site}${p}`)).join("\n"));
  const result = f.migrate(f.commit());
  assert.equal(result.status, 1);
  const { issues } = JSON.parse(readFileSync(f.manifest));
  assert.deepEqual(issues.unsupported.map(({ target }) => target), [`public/${extra}`]);
  assert.equal(git(f.root, "status", "--porcelain"), "");
});

test("check reports missing WebP in an approved mockup reference", (t) => {
  const f = fixture(t);
  const target = mockupImages[0].replace(/\.png$/, ".webp");
  f.put(archiveMockup, cssPoster(`${site}${target}`));
  f.commit();
  const result = f.check();
  assert.equal(result.status, 1, result.stdout);
  assert.deepEqual(JSON.parse(result.stdout).dangling, [{ file: archiveMockup, value: `${site}${target}`, target: `public/${target}` }]);
  assert.equal(git(f.root, "status", "--porcelain"), "");
});

test("check detects missing local deck images and reports remaining formats without writing", async (t) => {
  const f = fixture(t);
  f.put("public/slides/deck/index.html", '<img src="missing.png"><img src="https://example.org/external.png">');
  f.put("public/images/photo.jpg", await image().jpeg().toBuffer());
  f.commit();
  const result = f.check();
  const report = JSON.parse(result.stdout);
  assert.equal(report.danglingCount, 1);
  assert.equal(report.dangling[0].target, "public/slides/deck/missing.png");
  assert.deepEqual(report.remaining, [{ sourcePath: "public/images/photo.jpg", sourceFormat: "jpeg" }]);
  assert.equal(result.status, 1);
  assert.equal(git(f.root, "status", "--porcelain"), "");
});

test("same tree is idempotent; an increment converts only the new image", async (t) => {
  const f = fixture(t);
  f.put("public/images/old.png", await image().png().toBuffer());
  assert.equal(f.migrate(f.commit()).status, 0);
  const migrated = f.commit();
  const second = f.migrate(migrated, `${f.manifest}.second`);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(JSON.parse(second.stdout).converted, 0);
  assert.equal(git(f.root, "status", "--porcelain"), "");
  f.put("public/images/new.png", await image("blue").png().toBuffer());
  const incremental = f.migrate(f.commit(), `${f.manifest}.third`);
  assert.equal(incremental.status, 0, incremental.stderr);
  f.commit();
  assert.equal(git(f.root, "diff", "--no-renames", "--name-only", "HEAD^", "HEAD"), "public/images/new.png\npublic/images/new.webp");
  assert.equal(JSON.parse(f.check().stdout).remainingCount, 0);
});
