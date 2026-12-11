import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, copyFileSync, lstatSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, posix, relative } from "node:path";
import { parseArgs } from "node:util";
import sharp from "sharp";

const site = new URL("https://kunihiros.github.io/vvc-generated/");
const slide = /^public\/slides\/.+\/deck-image\.png$/;
const deckPage = /^public\/slides\/.+\/index\.html$/;
const content = /^src\/content\/.*\.md$/;
const archiveMockup = "docs/mockups/kun-377-archive-designs/index.html";
// KUN-6617 authorizes only these four posters in this one historical mockup.
const approvedMockupDecks = new Set([
  "agentic-search-for-context-engineering-f8537dca",
  "claude-code-dynamic-workflows-要約スライド-81ac236a",
  "linear-diffs-読みやすいスライド-26934d45",
  "車載データのプライバシーリスク-保険-第三者利用まで-103495ee",
].map((name) => `public/slides/2026/05/${name}`));
const legacyExtension = /\.(?:png|jpe?g)$/i;
const imageExtension = /\.(?:png|jpe?g|webp|gif|svg|avif|ico|bmp)$/i;
const pngHeader = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function git(root, ...args) {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

function trackedFiles(root) {
  return git(root, "ls-files", "--stage", "-z").split("\0").filter(Boolean).map((entry) => {
    const [mode, , stage] = entry.slice(0, entry.indexOf("\t")).split(" ");
    const path = entry.slice(entry.indexOf("\t") + 1);
    if (!/^100[67]/.test(mode) || stage !== "0" || !lstatSync(join(root, path)).isFile()) {
      throw new Error(`Not a regular tracked file in a complete checkout: ${path}`);
    }
    return path;
  });
}

function formatOf(bytes) {
  if (bytes.subarray(0, 8).equals(pngHeader)) return "png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpeg";
  if (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") return "webp";
  return null;
}

function hasApngControl(bytes) {
  for (let start = 8; start + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(start);
    if (start + 12 + length > bytes.length) throw new Error("Invalid PNG chunk length");
    const type = bytes.toString("ascii", start + 4, start + 8);
    if (["acTL", "fcTL", "fdAT"].includes(type)) return true;
    if (type === "IEND") return false;
    start += length + 12;
  }
  throw new Error("PNG is missing IEND");
}

function replacementPath(path) {
  return legacyExtension.test(path) ? path.replace(legacyExtension, ".webp") : `${path}.webp`;
}

function findCandidates(root, files) {
  const candidates = [];
  for (const sourcePath of files) {
    if (!slide.test(sourcePath) && !sourcePath.startsWith("public/images/")) continue;
    const format = formatOf(readFileSync(join(root, sourcePath)));
    if (slide.test(sourcePath) || legacyExtension.test(sourcePath) || format === "png" || format === "jpeg") {
      candidates.push({ sourcePath, sourceFormat: format, outputPath: replacementPath(sourcePath), status: "pending" });
    }
  }
  return candidates;
}

function sitePath(value, owner) {
  const token = value.split(/[?#]/, 1)[0];
  let pathname;
  try {
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(token)) {
      const url = new URL(token, site);
      if (url.origin !== site.origin || !url.pathname.startsWith(site.pathname)) return null;
      pathname = `public/${decodeURIComponent(url.pathname.slice(site.pathname.length))}`;
    } else {
      const decoded = decodeURIComponent(token);
      if (decoded.startsWith(site.pathname)) pathname = `public/${decoded.slice(site.pathname.length)}`;
      else if (decoded.startsWith("/slides/") || decoded.startsWith("/images/")) pathname = `public${decoded}`;
      else if (decoded.startsWith("public/")) pathname = decoded;
      else if (/^(?:slides|images)\//.test(decoded)) pathname = `public/${decoded}`;
      else if (!decoded.startsWith("/")) pathname = posix.join(posix.dirname(owner), decoded);
    }
  } catch {
    return null;
  }
  if (!pathname) return null;
  const normalized = posix.normalize(pathname);
  return normalized.startsWith("public/") ? normalized : null;
}

function thumbnailReferences(text) {
  const header = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)^(?:---|\.\.\.)[ \t]*\r?$/m.exec(text);
  if (!header || header.index !== 0) return [];
  const lineOffset = text.indexOf("\n") + 1;
  return Array.from(header[1].matchAll(/^thumbnailUrl[ \t]*:[ \t]*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^ \t\r\n]+))/gm), (m) => {
    const value = m[1] ?? m[2] ?? m[3];
    return { value, start: lineOffset + m.index + m[0].lastIndexOf(value) };
  });
}

function deckReferences(text) {
  const sites = /(?:\b(srcset|src|href|poster|content|background)\s*=\s*|\burl\(\s*)(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"'=<>`)]+))/gi;
  return Array.from(text.matchAll(sites)).flatMap((m) => {
    const value = m[2] ?? m[3] ?? m[4];
    const start = m.index + m[0].lastIndexOf(value);
    if (m[1]?.toLowerCase() !== "srcset") return [{ value, start }];
    // Data URLs include embedded commas; do not reinterpret their payload as paths.
    if (/\bdata:/i.test(value)) return [];
    return Array.from(value.matchAll(/(?:^|,)\s*([^,\s]+)/g), (part) => ({
      value: part[1], start: start + part.index + part[0].lastIndexOf(part[1]),
    }));
  });
}

function approvedMockupReferences(text) {
  const refs = [];
  for (const match of text.matchAll(/\burl\(\s*(["'])([^"'\r\n]+)\1\s*\)/gi)) {
    const value = match[2];
    if (!value.startsWith(site.href)) continue;
    const target = sitePath(value, archiveMockup);
    if (!target || !/^deck-image\.(?:png|webp)$/.test(posix.basename(target)) || !approvedMockupDecks.has(posix.dirname(target))) continue;
    refs.push({ value, start: match.index + match[0].indexOf(value) });
  }
  return refs;
}

function maybeText(root, file) {
  const bytes = readFileSync(join(root, file));
  // Binary asset files cannot contain static references in the formats this archive serves.
  if (formatOf(bytes) || bytes.includes(0)) return null;
  try {
    return decoder.decode(bytes);
  } catch {
    if (content.test(file) || deckPage.test(file) || file === archiveMockup) throw new Error(`Expected UTF-8 text: ${file}`);
    return null;
  }
}

function inspectReferences(root, files, candidates) {
  const bySource = new Map(candidates.map((entry) => [entry.sourcePath, entry]));
  const present = new Set(files);
  const overrides = new Map();
  const unsupported = [];
  const dangling = [];

  for (const file of files) {
    if (bySource.has(file)) continue;
    const text = maybeText(root, file);
    if (text === null) continue;
    const allowed = new Map();
    const isDeck = deckPage.test(file);
    const refs = isDeck ? deckReferences(text)
      : content.test(file) ? thumbnailReferences(text)
      : file === archiveMockup ? approvedMockupReferences(text) : [];
    for (const { value, start } of refs) {
      const target = sitePath(value, file);
      if (!target || !imageExtension.test(target)) continue;
      if (!present.has(target)) dangling.push({ file, value, target });
      const entry = bySource.get(target);
      if (!entry || (isDeck ? !/^(?:\.\/)?deck-image\.png(?:[?#]|$)/.test(value) : !value.startsWith(site.href))) continue;
      const base = value.split(/[?#]/, 1)[0];
      if (!legacyExtension.test(base)) continue;
      allowed.set(start, { start, length: base.length, replacement: base.replace(legacyExtension, ".webp"), target });
    }

    if (bySource.size) {
      // Look beyond the approved slots: HTML/CSS, Markdown, JSON, docs and sources.
      const tokens = /[^\s"'<>`()\[\]{},;=]+/g;
      for (const { 0: token, index } of text.matchAll(tokens)) {
        const target = sitePath(token, file);
        if (!bySource.has(target) || allowed.get(index)?.target === target) continue;
        unsupported.push({ file, line: text.slice(0, index).split("\n").length, value: token, target });
      }
    }

    let updated = text;
    for (const { start, length, replacement } of [...allowed.values()].reverse()) {
      updated = updated.slice(0, start) + replacement + updated.slice(start + length);
    }
    if (updated !== text) overrides.set(file, updated);
  }
  return { overrides, unsupported, dangling };
}

async function describe(bytes) {
  const image = sharp(bytes, { failOn: "warning" });
  const meta = await image.metadata();
  if ((meta.format === "png" && hasApngControl(bytes)) || (meta.pages ?? 1) !== 1) {
    throw new Error("Animated images are not supported");
  }
  const { info, data } = await image.autoOrient().toColourspace("srgb").ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  let transparency = false;
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] !== 255) { transparency = true; break; }
  }
  return {
    format: meta.format,
    encodedDimensions: [meta.width, meta.height],
    dimensions: [info.width, info.height],
    transparency,
  };
}

function resultOutput(result) {
  console.log(JSON.stringify(result));
}

async function migrate(root, files, candidates, fixedSha, startedAt, manifestFile) {
  const scratch = mkdtempSync(join(tmpdir(), "vvc-webp-"));
  const manifest = { fixedSha, startedAt, quality: 85, result: "failed", entries: candidates };
  const sources = new Set(candidates.map(({ sourcePath }) => sourcePath));
  const tracked = new Set(files);
  const outputPaths = new Set();
  const staged = [];
  try {
    for (const entry of candidates) {
      if (outputPaths.has(entry.outputPath) || sources.has(entry.outputPath)) {
        throw new Error(`Output collision: ${entry.outputPath}`);
      }
      outputPaths.add(entry.outputPath);
    }
    const refs = inspectReferences(root, files, candidates);
    if (refs.unsupported.length || refs.dangling.length) {
      manifest.issues = { unsupported: refs.unsupported, dangling: refs.dangling };
      throw new Error(`Reference preflight failed (unsupported=${refs.unsupported.length}, dangling=${refs.dangling.length})`);
    }
    for (const [index, entry] of candidates.entries()) {
      try {
        const src = readFileSync(join(root, entry.sourcePath));
        entry.sourceSha256 = sha256(src);
        if (!["png", "jpeg"].includes(entry.sourceFormat)) throw new Error("Input is not PNG or JPEG");
        const source = await describe(src);
        entry.sourceDimensions = source.dimensions;
        entry.sourceEncodedDimensions = source.encodedDimensions;
        entry.sourceTransparency = source.transparency;
        const superseded = tracked.has(entry.outputPath);
        const output = superseded
          ? readFileSync(join(root, entry.outputPath))
          : await sharp(src, { failOn: "warning" }).autoOrient().webp({ quality: 85, lossless: false, alphaQuality: 100 }).toBuffer();
        const decoded = await describe(output);
        entry.outputSha256 = sha256(output);
        entry.outputDimensions = decoded.dimensions;
        entry.outputTransparency = decoded.transparency;
        if (decoded.format !== "webp" || decoded.dimensions.some((dim, i) => dim !== source.dimensions[i]) || decoded.transparency !== source.transparency) {
          throw new Error("WebP output failed format, dimensions or transparency verification");
        }
        if (!superseded) {
          const path = join(scratch, `${index}.webp`);
          writeFileSync(path, output);
          staged.push([path, entry.outputPath]);
        }
        entry.status = superseded ? "superseded" : "converted";
      } catch (err) {
        entry.status = "failed";
        entry.error = err.message;
        throw new Error(`${entry.sourcePath}: ${err.message}`, { cause: err });
      }
    }

    // No candidate/reference/encoder failure can reach worktree writes. If an I/O
    // failure occurs here, the CLI exits nonzero; do not publish the partial result.
    for (const [path, output] of staged) copyFileSync(path, join(root, output), constants.COPYFILE_EXCL);
    for (const [path, text] of refs.overrides) writeFileSync(join(root, path), text, "utf8");
    for (const path of sources) unlinkSync(join(root, path));
    manifest.result = "success";
    resultOutput({ fixedSha, startedAt, converted: staged.length, superseded: candidates.length - staged.length, rewrittenFiles: refs.overrides.size });
  } catch (err) {
    manifest.error = err.message;
    throw err;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
    writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
  }
}

async function main() {
  const startedAt = new Date().toISOString();
  const { values } = parseArgs({ options: {
    check: { type: "boolean" }, migrate: { type: "boolean" },
    "source-sha": { type: "string" }, manifest: { type: "string" },
  } });
  if (Boolean(values.check) === Boolean(values.migrate)) throw new Error("Use exactly one of --check and --migrate");
  const root = realpathSync(process.cwd());
  if (git(root, "rev-parse", "--show-toplevel").trim() !== root) throw new Error("Run in the repository root");
  const head = git(root, "rev-parse", "HEAD").trim();
  const files = trackedFiles(root);
  if (values.check) {
    if (values["source-sha"] || values.manifest) throw new Error("--check does not accept source or output options");
    const { dangling } = inspectReferences(root, files, []);
    const remaining = findCandidates(root, files).map(({ sourcePath, sourceFormat }) => ({ sourcePath, sourceFormat }));
    resultOutput({ head, danglingCount: dangling.length, dangling, remainingCount: remaining.length, remaining });
    if (dangling.length) process.exitCode = 1;
    return;
  }
  if (!/^[0-9a-f]{40}$/.test(values["source-sha"] ?? "") || head !== values["source-sha"]) throw new Error("HEAD does not match the required --source-sha");
  const branch = git(root, "branch", "--show-current").trim();
  if (!branch || branch === "main") throw new Error("Migration requires a dedicated branch, not main or a detached HEAD");
  if (git(root, "status", "--porcelain", "--untracked-files=all", "-z")) throw new Error("Migration requires a clean worktree");
  if (!values.manifest || !isAbsolute(values.manifest)) throw new Error("--manifest must be an absolute path outside the repository");
  const manifestDir = relative(root, realpathSync(dirname(values.manifest)));
  if (!manifestDir.startsWith("../") && manifestDir !== "..") throw new Error("--manifest must be outside the repository");
  // Hold a newly-created, external manifest open; do not follow or replace an existing path.
  const candidates = findCandidates(root, files);
  const manifestFile = openSync(values.manifest, "wx", 0o600);
  try {
    await migrate(root, files, candidates, head, startedAt, manifestFile);
  } finally {
    closeSync(manifestFile);
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
