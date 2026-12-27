import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const revision = "dda522bce37387f1b853d9095713bfaa924c8423";
const checksum = "7804c9eef13e59bf2783aad9882ef9db8f3f3f9e8d631874b1d348d550a3693f";

export function buildsAppImage(args: string[]): boolean {
  if (args.includes("--no-bundle")) return false;
  const targets = args.join(" ").match(/(?:^| )(?:--bundles|-b)[= ]+([^-]*)/);
  return !targets || targets[1].split(/[, ]+/).some((value) => ["appimage", "all"].includes(value));
}

// Tauri uses the GTK plugin from $XDG_CACHE_HOME/tauri when present. Keep
// this override local to this project's build and out of other Tauri builds.
export async function prepareAppImage(cache: string): Promise<void> {
  const tools = join(cache, "tauri");
  await mkdir(tools, { recursive: true });
  const original = join(tools, `gtk-${revision}.sh`);
  const cached = Bun.file(original);
  const haveSource = await cached.exists();
  const source = haveSource ? await cached.text() : await downloadPlugin();
  if (createHash("sha256").update(source).digest("hex") !== checksum) {
    throw new Error("Unexpected linuxdeploy GTK plugin contents");
  }
  if (!haveSource) await writeFile(original, source);
  // Some distributions build the pixbuf loaders into GTK and ship no loader
  // directory. The pinned plugin otherwise aborts on realpath during bundling.
  const plugin = source
    .replace('copy_lib_tree "$gdk_pixbuf_binarydir"', 'if [[ -d "$gdk_pixbuf_binarydir" ]]; then\ncopy_lib_tree "$gdk_pixbuf_binarydir"')
    .replace('echo "Copying more libraries"', 'fi\necho "Copying more libraries"');
  const patch = await readFile(join(import.meta.dir, "appimage-gtk.sh"), "utf8");
  await writeFile(join(tools, "linuxdeploy-plugin-gtk.sh"), plugin + "\n" + patch, { mode: 0o755 });
}

async function downloadPlugin(): Promise<string> {
  const response = await fetch(
    `https://raw.githubusercontent.com/tauri-apps/linuxdeploy-plugin-gtk/${revision}/linuxdeploy-plugin-gtk.sh`,
  );
  if (!response.ok) throw new Error(`Downloading the GTK plugin failed (HTTP ${response.status})`);
  return response.text();
}
