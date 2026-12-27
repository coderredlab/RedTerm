// Compile once and use the same WebAssembly module in every Tauri WebView.
import { join, resolve } from "node:path";
import { mkdirSync } from "node:fs";

const root = resolve(import.meta.dir, "..");
const crate = join(root, "crates", "terminal-wgpu");
const output = join(root, "src", "lib", "terminal", "wasm");
const manifest = join(crate, "Cargo.toml");
const target = resolve(root, process.env.REDTERM_WASM_TARGET_DIR ?? process.env.CARGO_TARGET_DIR ?? join(crate, "target"));

const [platform, ...args] = Bun.argv.slice(2);
if (args[0] === "--") args.shift();
if (platform && !["desktop", "android", "ios"].includes(platform)) {
  throw new Error("Expected desktop, android or ios");
}

async function run(cmd: string[]) {
  const child = Bun.spawn(cmd, {
    cwd: root,
    env: { ...process.env, VITE_REDTERM_WGPU: "1" },
    stdin: "inherit", stdout: "inherit", stderr: "inherit",
  });
  if (await child.exited !== 0) throw new Error(`${cmd[0]} failed`);
}

await run(["cargo", "build", "--locked", "--release", "--target", "wasm32-unknown-unknown",
  "--manifest-path", manifest, "--target-dir", target]);
mkdirSync(output, { recursive: true });
await run(["wasm-bindgen", "--target", "web", "--out-dir", output, "--out-name", "terminal",
  join(target, "wasm32-unknown-unknown", "release", "redterm_terminal_wgpu.wasm")]);

if (platform) {
  const command = platform === "desktop" ? ["scripts/build-desktop.ts"] : ["run", "tauri", platform, "build"];
  await run([process.execPath, ...command, "--config", "src-tauri/tauri.wgpu.conf.json", ...args]);
}
