import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildsAppImage } from "./linux-appimage";

test("only AppImage builds need the GTK plugin", () => {
  expect(buildsAppImage([])).toBe(true);
  expect(buildsAppImage(["--bundles", "appimage", "deb", "--verbose"])).toBe(true);
  expect(buildsAppImage(["-b", "deb,appimage"])).toBe(true);
  expect(buildsAppImage(["--bundles=deb"])).toBe(false);
  expect(buildsAppImage(["--no-bundle"])).toBe(false);
});

test.skipIf(process.platform !== "linux")("GTK hook keeps native Wayland, explicit X11 and restart arguments", () => {
  const dir = mkdtempSync(join(tmpdir(), "RedTerm test "));
  try {
    const hook = join(dir, "hook.sh");
    const bin = join(dir, "usr/bin/redterm");
    const lib = join(dir, "usr/lib");
    mkdirSync(lib, { recursive: true });
    mkdirSync(join(dir, "usr/bin"));
    writeFileSync(join(lib, "libwayland-client.so.0"), "");
    writeFileSync(hook, "export GDK_BACKEND=x11 # upstream default\n");
    writeFileSync(bin, '#!/bin/bash\necho "$GDK_BACKEND|$GDK_SCALE|$APPIMAGE|$1|$2"\n', { mode: 0o755 });
    const env = { APPDIR: dir, HOOKFILE: hook, APPIMAGE: "/tmp/Red Term.AppImage", PATH: "/bin:/usr/bin" };
    const patch = join(import.meta.dir, "appimage-gtk.sh");
    const result = Bun.spawnSync(["bash", "-e", patch], { env });
    expect(result.exitCode).toBe(0);
    expect(existsSync(join(lib, "libwayland-client.so.0"))).toBe(false);
    expect(existsSync(join(lib, "wayland-fallback/libwayland-client.so.0"))).toBe(true);
    expect(readFileSync(hook, "utf8")).not.toContain("upstream default");
    function launch(display: string, backend: string) {
      const launched = Bun.spawnSync(["bash", "-e", hook, "a b", "c"], {
        env: { ...env, WAYLAND_DISPLAY: display, GDK_BACKEND: backend, GDK_SCALE: "2" },
      });
      expect(launched.exitCode).toBe(0);
      return launched.stdout.toString().trim();
    }
    expect(launch("wayland-1", "")).toBe("wayland,x11||/tmp/Red Term.AppImage|a b|c");
    expect(launch("wayland-1", "wayland,x11,*")).toStartWith("wayland,x11,*||");
    expect(launch("wayland-1", "x11")).toStartWith("x11|2|");
    expect(launch("", "")).toStartWith("|2|");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
