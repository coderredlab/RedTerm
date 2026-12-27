#!/usr/bin/env bun

import { delimiter, join } from "node:path";
import { buildsAppImage, prepareAppImage } from "./linux-appimage";

const projectRoot = join(import.meta.dir, "..");
const environment = { ...process.env };
const args = Bun.argv.slice(2);
const target = args.find(arg => arg.startsWith("--target="))?.slice("--target=".length)
  ?? args.find((_, i) => args[i - 1] === "--target" || args[i - 1] === "-t");
// Only Linux desktop has passed the default-on rollout checks. A cross build
// follows its target triple, never the OS hosting the compiler.
const linux = target ? target.includes("-linux-") : process.platform === "linux";
environment.VITE_REDTERM_WGPU_DEFAULT = linux ? "1" : "0";

if (process.platform === "linux" && buildsAppImage(args)) {
  environment.XDG_CACHE_HOME = join(projectRoot, "src-tauri", "target", "appimage-cache");
  // linuxdeploy's bundled strip cannot read Arch libraries with .relr.dyn.
  if (await Bun.file("/etc/arch-release").exists()) environment.NO_STRIP ??= "1";
  await prepareAppImage(environment.XDG_CACHE_HOME);
}

if (process.platform === "darwin") {
  const dmgToolsPath = join(import.meta.dir, "dmg-tools");
  environment.PATH = environment.PATH
    ? `${dmgToolsPath}${delimiter}${environment.PATH}`
    : dmgToolsPath;
  environment.CI = "true";
  environment.REDTERM_PROJECT_ROOT = projectRoot;
  delete environment.TAURI_BUNDLER_DMG_IGNORE_CI;
}

const tauri = Bun.spawn(
  [
    "tauri",
    "build",
    "--config",
    "src-tauri/tauri.desktop.conf.json",
    ...args
  ],
  {
    cwd: projectRoot,
    env: environment,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit"
  }
);

process.exit(await tauri.exited);
