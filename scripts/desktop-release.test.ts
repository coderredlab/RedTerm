import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildManifest, channel, checkAdvance, feeds, validateRelease } from "./desktop-release";

const config = (version: string, feed: string, wix?: string) => ({
  version,
  plugins: { updater: { endpoints: [feed] } },
  bundle: { windows: { wix: { version: wix } } },
});

test("desktop build version, tag, MSI metadata and feed agree", async () => {
  const actual = await Bun.file("src-tauri/tauri.desktop.conf.json").json();
  expect(validateRelease(actual, "v" + actual.version)).toBe(channel(actual.version));
  expect(validateRelease(config("1.8.0", feeds.stable), "v1.8.0")).toBe("stable");
  const beta = config("1.8.0-beta.1", feeds.beta, "1.8.0.1");
  expect(validateRelease(beta, "v1.8.0-beta.1")).toBe("beta");
  expect(() => validateRelease(beta, "v1.8.0")).toThrow();
  expect(() => validateRelease(config("1.8.0", feeds.beta), "v1.8.0")).toThrow();
  expect(() => validateRelease(config("1.8.0", feeds.stable, "1.8.0.1"), "v1.8.0")).toThrow();
  for (const invalid of [
    config(beta.version, feeds.beta), config(beta.version, feeds.beta, "1.8.0.2"),
    config(beta.version, feeds.stable, "1.8.0.1"),
    config("1.8.0-beta.65536", feeds.beta, "1.8.0.65536"),
  ]) expect(() => validateRelease(invalid, "v" + invalid.version)).toThrow();
  beta.plugins.updater.endpoints.push(feeds.stable);
  expect(() => validateRelease(beta, "v" + beta.version)).toThrow();
});

test("fail closed on unknown tags and stale or cross-channel feeds", () => {
  for (const version of ["1.0", "01.2.3", "1.8.0-beta.0", "1.8.0-beta.01", "1.8.0-rc.2",
    "1.8.0-beta.1+build", "1.8.0\n", "1.8.0-beta", "v1.8.0"]) {
    expect(() => channel(version)).toThrow();
  }
  checkAdvance("1.8.0-beta.9", "1.8.0-beta.10");
  checkAdvance("1.7.43", "1.8.0");
  for (const previous of ["1.8.0-beta.10", "1.8.0-beta.2", "1.7.43"]) {
    expect(() => checkAdvance(previous, "1.8.0-beta.2")).toThrow();
  }
  expect(() => checkAdvance("1.8.0-beta.1", "1.8.0")).toThrow();
});

test("signed updater manifests link to the versioned package for each platform", () => {
  const dir = mkdtempSync(join(tmpdir(), "redterm-release-"));
  try {
    // upload-artifact preserves each platform's subdirectories under bundle/.
    for (const [subdir, ext] of Object.entries({
      appimage: ".AppImage", deb: ".deb", macos: ".app.tar.gz", nsis: "-setup.exe",
    })) {
      mkdirSync(join(dir, subdir));
      writeFileSync(join(dir, subdir, "RedTerm" + ext), "package");
      writeFileSync(join(dir, subdir, "RedTerm" + ext + ".sig"), "signature" + ext + "\n");
    }
    for (const version of ["1.8.0-beta.1", "1.8.0"]) {
      const manifest = buildManifest(dir, version, "2026-12-27T00:00:00Z");
      expect(manifest.version).toBe(version);
      const { platforms } = manifest;
      expect(Object.keys(platforms)).toHaveLength(5);
      expect(platforms["darwin-aarch64"]).toEqual(platforms["darwin-x86_64"]);
      for (const [target, ext] of Object.entries({
        "linux-x86_64": ".AppImage", "linux-x86_64-deb": ".deb",
        "darwin-x86_64": ".app.tar.gz", "windows-x86_64": "-setup.exe",
      })) {
        expect(platforms[target]).toEqual({
          signature: "signature" + ext,
          url: "https://github.com/coderredlab/RedTerm/releases/download/v" + version + "/RedTerm" + ext,
        });
      }
    }
    writeFileSync(join(dir, "deb", "RedTerm.deb.sig"), " ");
    expect(() => buildManifest(dir, "1.8.0-beta.2", "")).toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
