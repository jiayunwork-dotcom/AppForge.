#!/usr/bin/env node
/**
 * AppForge release artifact boundary.
 *
 * The production build emits source maps next to the compiled JavaScript so
 * `npm run sentry:sourcemaps -- --validate dist` can upload them to Sentry.
 * The CI release artifact and the Deploy Preview artifact must never ship
 * those maps or the mapping links that point at them. This script keeps the
 * two concerns explicit:
 *
 *   clean <dir>      Remove a previous build tree before compilation so that
 *                    outputs of removed/renamed sources cannot survive in
 *                    `dist` (tsc does not clean outDir and Vite only empties
 *                    dist/client).
 *
 *   finalize <dir>   Turn the Sentry-mapped build tree into a shippable
 *                    package: delete every standalone *.map, strip
 *                    sourceMappingURL links (including inline data: maps)
 *                    and Sentry debug-id injection comments from text
 *                    assets, verify the boundary, and write SHA256SUMS.txt
 *                    covering exactly the other files in the package.
 *
 * The upload step must run BEFORE `finalize` while the maps are still present.
 */
import { createHash } from "node:crypto";
import {
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import {
  basename,
  dirname,
  extname,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { fileURLToPath } from "node:url";

export const MANIFEST_NAME = "SHA256SUMS.txt";

const TEXT_EXTENSIONS = new Set([
  ".js",
  ".mjs",
  ".cjs",
  ".css",
  ".html",
  ".htm",
]);

// `//# sourceMappingURL=...` / `//@ sourceMappingURL=...` line comments, plus
// the `//# debugId=<uuid>` comments injected by sentry-cli. Debug ids are
// only resolvable through the maps that are uploaded to Sentry; the package
// never contains those maps and random ids would break byte-reproducible
// packages across clean rebuilds.
const JS_DIRECTIVE_RE =
  /[ \t]*\/\/[#@][ \t]*(?:sourceMappingURL|debugId)\s*=[^\r\n]*/g;
// Block-comment form used by some CSS/JS toolchains: /*# sourceMappingURL=… */
const BLOCK_DIRECTIVE_RE =
  /[ \t]*\/\*[#@][ \t]*sourceMappingURL\s*=[\s\S]*?\*\/[ \t]*/g;
// Defensive HTML-comment form.
const HTML_DIRECTIVE_RE =
  /[ \t]*<!--[ \t]*#?[ \t]*sourceMappingURL\s*=[^>]*-->/g;

export function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

export function walkFiles(root) {
  const files = [];
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        files.push(full);
      }
    }
  }
  return files;
}

/** Remove every source-map / debug-id directive comment from generated text. */
export function stripMappingReferences(content) {
  return content
    .replace(BLOCK_DIRECTIVE_RE, "")
    .replace(HTML_DIRECTIVE_RE, "")
    .replace(JS_DIRECTIVE_RE, "");
}

export function cleanOutputDir(inputDir) {
  const root = resolve(inputDir);
  if (root === "/" || root === process.env.HOME) {
    throw new Error(`Refusing to clean unsafe directory: ${root}`);
  }
  rmSync(root, { recursive: true, force: true });
  return root;
}

/**
 * Assert that the homepage's built local static references are packaged.
 * `/config.js` is intentionally not a static file: src/server.ts serves it
 * as a runtime route. External URLs and data URIs are not package assets.
 */
function verifyHomeReferences(root) {
  const htmlPath = join(root, "client", "index.html");
  if (!existsSync(htmlPath)) {
    throw new Error("Missing required homepage: client/index.html");
  }
  const html = readFileSync(htmlPath, "utf8");
  const references = new Set();
  for (const match of html.matchAll(/(?:src|href)\s*=\s*"([^"]+)"/gi)) {
    references.add(match[1]);
  }
  for (const ref of references) {
    if (
      /^https?:\/\//i.test(ref) ||
      ref.startsWith("//") ||
      ref.startsWith("data:")
    ) {
      continue;
    }
    if (!ref.startsWith("/")) {
      continue;
    }
    const pathname = ref.split("?", 1)[0].split("#", 1)[0];
    if (pathname === "/config.js") {
      continue;
    }
    if (
      !pathname.startsWith("/assets/") &&
      !pathname.startsWith("/branding/")
    ) {
      continue;
    }
    const target = join(root, "client", pathname);
    if (!existsSync(target)) {
      throw new Error(
        `Homepage references missing packaged static asset: ${ref}`,
      );
    }
  }
}

export function finalizePackage(inputDir) {
  const root = resolve(inputDir);
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    throw new Error(`Package directory not found: ${root}`);
  }

  for (const required of ["server.js", join("client", "index.html")]) {
    if (!existsSync(join(root, required))) {
      throw new Error(`Missing required package member: ${required}`);
    }
  }

  // 1) Standalone source maps never ship in the package.
  let mapsRemoved = 0;
  for (const file of walkFiles(root)) {
    if (file.endsWith(".map")) {
      rmSync(file, { force: true });
      mapsRemoved += 1;
    }
  }

  // 2) Strip mapping links / injected debug ids from every text asset.
  let strippedFiles = 0;
  for (const file of walkFiles(root)) {
    if (!TEXT_EXTENSIONS.has(extname(file).toLowerCase())) {
      continue;
    }
    const original = readFileSync(file, "utf8");
    const cleaned = stripMappingReferences(original);
    if (cleaned !== original) {
      writeFileSync(file, cleaned);
      strippedFiles += 1;
    }
  }

  // 3) Hard boundary scan over the resulting tree.
  const remaining = walkFiles(root);
  for (const file of remaining) {
    const rel = relative(root, file).split(sep).join("/");
    if (file.endsWith(".map")) {
      throw new Error(`Standalone source map remains in package: ${rel}`);
    }
    if (readFileSync(file).includes(Buffer.from("sourceMappingURL"))) {
      throw new Error(`Mapping link remains in packaged file: ${rel}`);
    }
  }

  // 4) The homepage and its built static resources must all be present.
  verifyHomeReferences(root);

  // 5) Write SHA256SUMS.txt in sha256sum format, sorted byte-wise exactly
  //    like the CI `find . -type f ! -name SHA256SUMS.txt | sort -z` flow.
  const entries = remaining
    .filter((file) => basename(file) !== MANIFEST_NAME)
    .map((file) => {
      const rel = relative(root, file).split(sep).join("/");
      const manifestPath = `./${rel}`;
      return { manifestPath, hash: sha256(readFileSync(file)) };
    })
    .sort((a, b) =>
      Buffer.compare(Buffer.from(a.manifestPath), Buffer.from(b.manifestPath)),
    );

  const manifestPath = join(root, MANIFEST_NAME);
  writeFileSync(
    manifestPath,
    `${entries.map((entry) => `${entry.hash}  ${entry.manifestPath}`).join("\n")}\n`,
  );

  // 6) Verify the manifest both parses and exactly covers the package.
  const manifestText = readFileSync(manifestPath, "utf8");
  const listed = [];
  for (const line of manifestText.split("\n")) {
    if (line === "") {
      continue;
    }
    const match = line.match(/^([0-9a-f]{64})  (.+)$/);
    if (!match) {
      throw new Error(`Malformed ${MANIFEST_NAME} line: ${line}`);
    }
    listed.push({ hash: match[1], manifestPath: match[2] });
  }

  const diskPaths = new Set(entries.map((entry) => entry.manifestPath));
  const manifestPaths = new Set(listed.map((entry) => entry.manifestPath));
  if (listed.length !== entries.length) {
    throw new Error(
      `SHA256SUMS covers ${listed.length} entries but package has ${entries.length} other files`,
    );
  }
  for (const manifestPathEntry of diskPaths) {
    if (!manifestPaths.has(manifestPathEntry)) {
      throw new Error(
        `SHA256SUMS is missing package file: ${manifestPathEntry}`,
      );
    }
  }
  for (const entry of listed) {
    if (!diskPaths.has(entry.manifestPath)) {
      throw new Error(
        `SHA256SUMS lists a file absent from the package: ${entry.manifestPath}`,
      );
    }
    const file = join(root, entry.manifestPath.slice(2));
    if (sha256(readFileSync(file)) !== entry.hash) {
      throw new Error(`SHA256 checksum mismatch for ${entry.manifestPath}`);
    }
  }

  return {
    root,
    mapsRemoved,
    strippedFiles,
    fileCount: entries.length,
    manifestEntries: listed.length,
  };
}

function usage() {
  console.error(
    "Usage: node scripts/release-artifact.mjs <clean|finalize> [package-dir]",
  );
}

function main(argv) {
  const [command, directory = "dist"] = argv;
  if (command === "clean") {
    const root = cleanOutputDir(directory);
    console.log(`release-artifact: cleaned build tree ${root}`);
    return;
  }
  if (command === "finalize") {
    const result = finalizePackage(directory);
    console.log(
      `release-artifact: finalized ${result.root} — removed ${result.mapsRemoved} map files, ` +
        `stripped mapping references in ${result.strippedFiles} files, ` +
        `SHA256SUMS.txt covers ${result.manifestEntries} files and verified every checksum`,
    );
    return;
  }
  usage();
  process.exitCode = 2;
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : "";
if (invokedPath && invokedPath === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}
