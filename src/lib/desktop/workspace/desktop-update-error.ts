type UpdateStep = "check" | "download" | "install";

// Tauri rejects with strings as well as Error objects. Do not display raw
// errors, which can include signed download URLs, paths or signature data.
export function desktopUpdateError(error: unknown, step: UpdateStep): string {
  const reason = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const prefix = {
    check: "Could not check for updates.",
    download: "The update download failed.",
    install: "The update could not be installed.",
  }[step];

  if (reason === "dpkg-unavailable") {
    return "This .deb installation requires dpkg, which was not found. On non-Debian systems, download and run the RedTerm AppImage instead.";
  }
  if (/signature|minisign|key id mismatch/i.test(reason)) {
    return "The update signature could not be verified. RedTerm blocked installation. Check for a newer release.";
  }
  if (/failed to install (?:\.deb )?package/i.test(reason)) {
    return "The system package installer failed. Check administrator access and package manager errors, then retry.";
  }
  if (/authentication failed or was cancelled/i.test(reason)) {
    return "The installer did not receive administrator approval. Retry and approve the installation.";
  }
  if (/no space left|disk (?:is )?full/i.test(reason)) {
    return prefix + " Free up disk space and try again.";
  }
  if (/permission denied|access is denied|read-only file system/i.test(reason)) {
    return prefix + " Check write access to the installation and temporary folders.";
  }
  if (/temp directory is not on the same mount/i.test(reason)) {
    return "RedTerm needs temporary space on the same drive as the AppImage. Move the AppImage to a writable local folder and retry.";
  }
  if (/failed to create temporary directory/i.test(reason)) {
    return prefix + " Check space and permissions in the temporary folder.";
  }
  if (/platforms?.*not found|unsupported application architecture|unsupported os/i.test(reason)) {
    return "The release has no update package for this platform. Check the RedTerm release page.";
  }
  if (/valid release JSON|invalid updater binary format|not found in the archive/i.test(reason)) {
    return prefix + " The release is missing or invalid. Check the RedTerm release page.";
  }
  const status = /download request failed with status: (\d{3})\b/i.exec(reason);
  if (status) return prefix + " The server returned HTTP " + status[1] + ". Check the RedTerm release page.";
  if (/timed? ?out/i.test(reason)) return prefix + " The request timed out. Check your connection and retry.";
  if (/error sending request|network|dns|connection|certificate|tls/i.test(reason)) {
    return prefix + " Check your network connection and access to GitHub releases.";
  }
  return prefix + " See the RedTerm release page for manual installation.";
}
