import { appendFileSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, join } from "node:path";

export const feeds = {
  stable: "https://github.com/coderredlab/RedTerm/releases/latest/download/latest.json",
  beta: "https://raw.githubusercontent.com/coderredlab/RedTerm/refs/heads/desktop-beta/latest.json",
};

type Config = {
  version: string;
  plugins: { updater: { endpoints: string[] } };
  bundle: { windows?: { wix?: { version?: string } } };
};

export function channel(version: string) {
  const parsed = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-beta\.([1-9]\d*))?$/.exec(version);
  if (!parsed || parsed[0] !== version) throw Error("Expected X.Y.Z or X.Y.Z-beta.N");
  return parsed[4] ? "beta" : "stable";
}

export function validateRelease(config: Config, tag: string) {
  const version = config.version;
  const track = channel(version);
  if (tag !== "v" + version) throw Error("Tag and desktop version differ");
  const endpoints = config.plugins.updater.endpoints;
  if (endpoints.length !== 1 || endpoints[0] !== feeds[track]) throw Error("Wrong desktop update feed");
  const wix = config.bundle.windows?.wix?.version;
  if (track === "beta") {
    const numeric = version.replace("-beta.", ".");
    if (wix !== numeric || Number(numeric.split(".")[3]) > 65535) throw Error("Wrong beta MSI version");
  } else if (wix !== undefined && wix !== version) {
    throw Error("Remove the beta MSI version for stable builds");
  }
  return track;
}

export function checkAdvance(previous: string, next: string) {
  if (channel(previous) !== channel(next) || Bun.semver.order(next, previous) <= 0) {
    throw Error("Update feed must advance within its own channel");
  }
}

export function buildManifest(directory: string, version: string, date: string) {
  channel(version);
  const files = readdirSync(directory, { recursive: true });
  function asset(suffix: string) {
    const names = files.filter(name => name.endsWith(suffix));
    if (names.length !== 1 || !statSync(join(directory, names[0])).size) {
      throw Error("Expected one nonempty " + suffix + " artifact");
    }
    const name = names[0];
    const signature = readFileSync(join(directory, name + ".sig"), "utf8").trim();
    if (!signature) throw Error("Missing signature for " + name);
    const url = "https://github.com/coderredlab/RedTerm/releases/download/v" + version + "/" + encodeURIComponent(basename(name));
    return { signature, url };
  }
  const mac = asset(".app.tar.gz");
  return {
    version, pub_date: date,
    platforms: {
      "linux-x86_64": asset(".AppImage"),
      "linux-x86_64-deb": asset(".deb"),
      "darwin-aarch64": mac,
      "darwin-x86_64": mac,
      "windows-x86_64": asset("-setup.exe"),
    },
  };
}

if (import.meta.main) {
  const config = await Bun.file("src-tauri/tauri.desktop.conf.json").json();
  const track = validateRelease(config, process.env.GITHUB_REF_NAME ?? "");
  switch (Bun.argv[2]) {
    case "validate":
      appendFileSync(process.env.GITHUB_ENV!, "VERSION=" + config.version + "\nCHANNEL=" + track + "\n");
      break;
    case "manifest":
      await Bun.write("release-assets/latest.json", JSON.stringify(
        buildManifest("release-assets", config.version, new Date().toISOString()), null, 2,
      ) + "\n");
      break;
    case "advance":
      checkAdvance(Bun.argv[3], config.version);
      break;
    default:
      throw Error("Expected validate, manifest or advance");
  }
}
