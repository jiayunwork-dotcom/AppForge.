import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// Vitest executes with the repository root as cwd (same assumption as the
// workflow-contract tests reading ".github/workflows/...").
const repoRoot = process.cwd();
const scriptPath = join(repoRoot, "scripts", "release-artifact.mjs");

const tempRoots: string[] = [];

function makeTempPackage(): string {
  const root = mkdtempSync(join(tmpdir(), "appforge-release-package-"));
  tempRoots.push(root);
  return root;
}

function runArtifact(command: "clean" | "finalize", directory: string): string {
  return execFileSync(process.execPath, [scriptPath, command, directory], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function runArtifactFailure(directory: string): string {
  try {
    execFileSync(process.execPath, [scriptPath, "finalize", directory], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { stderr?: string };
    return failure.stderr ?? failure.message;
  }
  throw new Error("release-artifact finalize unexpectedly succeeded");
}

function walkFiles(root: string): string[] {
  const out: string[] = [];
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile()) out.push(full);
    }
  }
  return out;
}

function sha256File(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function writeMappedFixture(
  root: string,
  debugId = "11111111-1111-4111-8111-111111111111",
) {
  mkdirSync(join(root, "client", "assets"), { recursive: true });
  mkdirSync(join(root, "client", "branding"), { recursive: true });
  mkdirSync(join(root, "utils"), { recursive: true });

  // Server startup bundle with the tsc sourceMappingURL link and the
  // sentry-cli debug-id injection that `npm run build` produces.
  writeFileSync(
    join(root, "server.js"),
    [
      'function start() { console.log("appforge server"); }',
      "start();",
      "//# sourceMappingURL=server.js.map",
      `//# debugId=${debugId}`,
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "server.js.map"),
    JSON.stringify({
      version: 3,
      file: "server.js",
      sources: ["../src/server.ts"],
      names: [],
      mappings: "AAAA,SAASA,KAAK,CAAC",
      debugId,
    }),
  );

  // Built homepage exactly like dist/client/index.html references the hashed
  // bundles, the branding icon and the dynamic /config.js route.
  writeFileSync(
    join(root, "client", "index.html"),
    [
      "<!doctype html><html><head>",
      '<link rel="icon" href="/branding/logo-mark.svg" type="image/svg+xml" />',
      '<script src="/config.js"></script>',
      '<script type="module" crossorigin src="/assets/index-app.js"></script>',
      '<link rel="stylesheet" crossorigin href="/assets/index-app.css">',
      '</head><body><div id="root"></div></body></html>',
      "",
    ].join("\n"),
  );

  writeFileSync(
    join(root, "client", "assets", "index-app.js"),
    [
      'const app = () => "AppForge";',
      "app();",
      "//# sourceMappingURL=index-app.js.map",
      `//# debugId=${debugId}`,
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "client", "assets", "index-app.js.map"),
    JSON.stringify({
      version: 3,
      file: "index-app.js",
      sources: ["../../../src/main.tsx"],
      sourcesContent: ['export const app = () => "AppForge";'],
      names: [],
      mappings: "AAAA,IAAM,MAAM,CAAC",
      debugId,
    }),
  );
  writeFileSync(
    join(root, "client", "assets", "index-app.css"),
    "body{color:#07080b}\n/*# sourceMappingURL=index-app.css.map */\n",
  );
  writeFileSync(
    join(root, "client", "branding", "logo-mark.svg"),
    "<svg xmlns='http://www.w3.org/2000/svg'/>",
  );

  // Leftover output of an unreferenced source removed in a previous round:
  // this is the stale file the old non-clean build used to keep forever.
  writeFileSync(
    join(root, "utils", "template-customizer.js"),
    "export function customizeTemplate(t){return t;}\n//# sourceMappingURL=template-customizer.js.map\n",
  );
  writeFileSync(
    join(root, "utils", "template-customizer.js.map"),
    JSON.stringify({
      version: 3,
      file: "template-customizer.js",
      sources: ["../src/utils/template-customizer.ts"],
      mappings: "",
    }),
  );
}

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("AppForge release artifact map boundary", () => {
  it("finalizes a mapped build tree into a map-free package with an exact manifest", () => {
    const root = makeTempPackage();
    writeMappedFixture(root);

    const output = runArtifact("finalize", root);
    expect(output).toContain("SHA256SUMS.txt");
    expect(output).toContain("removed 3 map files");

    // No standalone maps survive anywhere in the package.
    const files = walkFiles(root);
    expect(files.some((file) => file.endsWith(".map"))).toBe(false);

    // No mapping links or injected debug ids remain in any packaged text file.
    for (const file of files) {
      const content = readFileSync(file, "utf8");
      expect(content).not.toContain("sourceMappingURL");
      expect(content).not.toMatch(/\/\/#\s*debugId=/);
    }

    // Runtime code and the homepage's static resources are intact.
    expect(readFileSync(join(root, "server.js"), "utf8")).toContain("start();");
    expect(existsSync(join(root, "client", "index.html"))).toBe(true);
    expect(existsSync(join(root, "client", "assets", "index-app.js"))).toBe(
      true,
    );
    expect(existsSync(join(root, "client", "assets", "index-app.css"))).toBe(
      true,
    );
    expect(existsSync(join(root, "client", "branding", "logo-mark.svg"))).toBe(
      true,
    );
    expect(readFileSync(join(root, "client", "index.html"), "utf8")).toContain(
      "/assets/index-app.js",
    );
    expect(readFileSync(join(root, "client", "index.html"), "utf8")).toContain(
      "/config.js",
    );

    // SHA256SUMS.txt verifies and covers exactly every other package file.
    const manifest = readFileSync(join(root, "SHA256SUMS.txt"), "utf8")
      .trim()
      .split("\n");
    const listedPaths = new Set<string>();
    for (const line of manifest) {
      expect(line).toMatch(/^[0-9a-f]{64} {2}\.\/.+$/);
      const [hash, manifestPath] = line.split("  ");
      listedPaths.add(manifestPath);
      expect(sha256File(join(root, manifestPath.slice(2)))).toBe(hash);
    }
    const diskPaths = new Set(
      files
        .map((file) => `./${relative(root, file).split("\\").join("/")}`)
        .filter((path) => path !== "./SHA256SUMS.txt"),
    );
    expect([...listedPaths].sort()).toEqual([...diskPaths].sort());

    // The same manifest passes the standard sha256sum -c gate used by CI.
    try {
      const check = execFileSync("sha256sum", ["-c", "SHA256SUMS.txt"], {
        cwd: root,
        encoding: "utf8",
      });
      expect(check).toContain("./server.js: OK");
    } catch (error) {
      // sha256sum is present in the AppForge CI/container image; if a host
      // lacks it the in-script cryptographic verification above still binds.
      expect((error as NodeJS.ErrnoException).code).toBe("ENOENT");
    }
  });

  it("produces byte-identical packages when only the random inject debug ids differ", () => {
    const keepDist = makeTempPackage();
    const cleanDist = makeTempPackage();
    writeMappedFixture(keepDist, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
    writeMappedFixture(cleanDist, "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb");

    runArtifact("finalize", keepDist);
    runArtifact("finalize", cleanDist);

    const mapTree = (root: string) => {
      const result = new Map<string, Buffer>();
      for (const file of walkFiles(root)) {
        const rel = relative(root, file).split("\\").join("/");
        result.set(rel, readFileSync(file));
      }
      return result;
    };

    const a = mapTree(keepDist);
    const b = mapTree(cleanDist);
    expect([...b.keys()].sort()).toEqual([...a.keys()].sort());
    for (const [rel, bytesA] of a) {
      expect(
        b.get(rel)?.equals(bytesA),
        `package bytes differ for ${rel}`,
      ).toBe(true);
    }
  });

  it("clean removes a previous build tree so stale outputs cannot persist", () => {
    const root = makeTempPackage();
    mkdirSync(join(root, "utils"), { recursive: true });
    writeFileSync(join(root, "utils", "template-customizer.js"), "stale\n");
    expect(existsSync(join(root, "utils", "template-customizer.js"))).toBe(
      true,
    );

    const output = runArtifact("clean", root);
    expect(output).toContain("cleaned build tree");
    expect(existsSync(root)).toBe(false);
  });

  it("fails finalization when required startup or homepage members are missing", () => {
    const root = makeTempPackage();
    expect(runArtifactFailure(root)).toContain(
      "Missing required package member: server.js",
    );

    mkdirSync(join(root, "client"), { recursive: true });
    writeFileSync(join(root, "server.js"), "start();\n");
    expect(runArtifactFailure(root)).toContain(
      "Missing required package member: client/index.html",
    );
  });

  it("wires the clean build, Sentry upload and package boundary into the repository", () => {
    const packageJson = JSON.parse(
      readFileSync(join(repoRoot, "package.json"), "utf8"),
    ) as { scripts: Record<string, string> };

    const build = packageJson.scripts.build;
    expect(build).toContain("scripts/release-artifact.mjs clean dist");
    expect(build.indexOf("release-artifact.mjs clean dist")).toBeLessThan(
      build.indexOf("tsc -p tsconfig.server.json"),
    );
    // The mandated npm invocation must keep appending --validate dist to the
    // stock sentry-cli upload command rather than a custom uploader.
    expect(packageJson.scripts["sentry:sourcemaps"]).toBe(
      "sentry-cli sourcemaps upload",
    );

    const ci = readFileSync(
      join(repoRoot, ".github", "workflows", "ci.yml"),
      "utf8",
    );
    const preview = readFileSync(
      join(repoRoot, ".github", "workflows", "deploy-preview.yml"),
      "utf8",
    );

    for (const workflow of [ci, preview]) {
      expect(workflow).toContain(
        "npm run sentry:sourcemaps -- --validate dist",
      );
      expect(workflow).toContain(
        "node scripts/release-artifact.mjs finalize dist",
      );
      expect(workflow).toContain("sha256sum -c SHA256SUMS.txt");
    }

    // Maps must be uploaded before the tree is stripped and sealed.
    expect(
      ci.indexOf("npm run sentry:sourcemaps -- --validate dist"),
    ).toBeLessThan(
      ci.indexOf("node scripts/release-artifact.mjs finalize dist"),
    );
    expect(
      preview.indexOf("npm run sentry:sourcemaps -- --validate dist"),
    ).toBeLessThan(
      preview.indexOf("node scripts/release-artifact.mjs finalize dist"),
    );

    // The helper itself is part of the repository and implements the boundary.
    const helper = readFileSync(
      join(repoRoot, "scripts", "release-artifact.mjs"),
      "utf8",
    );
    expect(helper).toContain("export function finalizePackage");
    expect(helper).toContain("sourceMappingURL");
    expect(
      statSync(join(repoRoot, "scripts", "release-artifact.mjs")).isFile(),
    ).toBe(true);
    expect(dirname(scriptPath)).toBe(join(repoRoot, "scripts"));
  });
});
