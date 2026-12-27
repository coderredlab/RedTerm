import { invoke } from "@tauri-apps/api/core";
import { getVersion } from "@tauri-apps/api/app";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import {
  confirm as confirmNative,
  message as messageNative,
  open,
  save,
} from "@tauri-apps/plugin-dialog";
import type { Update } from "@tauri-apps/plugin-updater";
import type { TerminalSnapshot } from "$lib/terminal/ansi-parser";
import { decodeTerminalSnapshot, encodeTerminalSnapshot } from "$lib/terminal/snapshot-codec";
import type {
  VoiceInputEvent,
  VoiceInputLanguage,
  VoicePermissionState,
} from "$lib/voice/voice-input-controller";
import { VOICE_INPUT_EVENT } from "$lib/voice/voice-input-controller";

export const MAX_CLIPBOARD_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_SSH_KEY_BYTES = 1024 * 1024;

export async function getAppVersion(): Promise<string> {
  return getVersion();
}

export interface DesktopUpdateInfo {
  version: string;
  notes: string | null;
}

/** Update object retained between check and download so callers stay free of plugin types. */
let pendingDesktopUpdate: Update | null = null;

export async function checkDesktopUpdate(): Promise<DesktopUpdateInfo | null> {
  // Lazy import: keeps the updater module out of test module graphs that mock core.
  const { check } = await import("@tauri-apps/plugin-updater");
  pendingDesktopUpdate = await check();
  return pendingDesktopUpdate
    ? { version: pendingDesktopUpdate.version, notes: pendingDesktopUpdate.body ?? null }
    : null;
}

export async function installDesktopUpdate(
  onProgress?: (downloaded: number, total: number | null) => void,
  onDownloaded?: () => void
): Promise<void> {
  const update = pendingDesktopUpdate;
  if (!update) {
    throw new Error("No pending desktop update. Run checkDesktopUpdate first.");
  }
  await invoke("check_update_installer");
  let downloaded = 0;
  let total: number | null = null;
  await update.downloadAndInstall((event) => {
    if (event.event === "Started") {
      total = event.data.contentLength ?? null;
      onProgress?.(0, total);
    } else if (event.event === "Progress") {
      downloaded += event.data.chunkLength;
      onProgress?.(downloaded, total);
    } else if (event.event === "Finished") {
      onDownloaded?.();
    }
  }, { timeout: 120_000 });
  pendingDesktopUpdate = null;
}

/** Restart through a custom command so the macOS exit-confirmation gate is bypassed cleanly. */
export async function relaunchDesktopApp(): Promise<void> {
  await invoke("restart_application");
}

/** Shared cooldown for terminal bells and OSC 99 messages across all sessions. */
const TERMINAL_NOTIFICATION_GLOBAL_COOLDOWN_MS = 2000;
let lastTerminalNotificationSentAt = -Infinity;
let terminalNotificationInFlight = false;

/** Sends a desktop notification when a background session rings the terminal bell. */
export async function sendDesktopBellNotification(sourceLabel: string): Promise<void> {
  return sendDesktopTerminalNotification(
    `${sourceLabel}: terminal bell`,
    "A background session is requesting attention."
  );
}

export async function sendDesktopTerminalNotification(
  title: string,
  body: string,
  canDeliver: () => boolean = () => true,
): Promise<void> {
  if (!canDeliver() || terminalNotificationInFlight ||
    Date.now() - lastTerminalNotificationSentAt < TERMINAL_NOTIFICATION_GLOBAL_COOLDOWN_MS) return;
  terminalNotificationInFlight = true;
  try {
    // Dynamic import on purpose: test module graphs replace @tauri-apps/api/core with a
    // partial mock, so a static plugin import would fail to load there (same as the updater).
    const { isPermissionGranted, requestPermission, sendNotification } =
      await import("@tauri-apps/plugin-notification");
    let granted = await isPermissionGranted();
    if (!granted) {
      granted = (await requestPermission()) === "granted";
    }
    if (!granted || !canDeliver()) return;
    const now = Date.now();
    if (now - lastTerminalNotificationSentAt < TERMINAL_NOTIFICATION_GLOBAL_COOLDOWN_MS) return;
    lastTerminalNotificationSentAt = now;
    sendNotification({ title, body });
  } finally {
    terminalNotificationInFlight = false;
  }
}


export async function listSystemFonts(monospaceOnly = false): Promise<string[]> {
  return invoke<string[]>("list_system_fonts", { monospaceOnly });
}

export async function confirmAction(message: string): Promise<boolean> {
  return confirmNative(message, { title: "RedTerm", kind: "warning" });
}

export async function showWarning(message: string): Promise<void> {
  await messageNative(message, { title: "RedTerm", kind: "warning" });
}

export interface AuthConfig {
  username: string;
  method: AuthMethod;
}

export type AuthMethod =
  | { type: "password"; password: string }
  | { type: "stored_password"; connection_id: string }
  | { type: "key"; key_id: string; passphrase?: string };

export interface SshDataEvent {
  session_id: string;
  seq: number;
  data: number[];
}

export interface SshSessionExitEvent {
  session_id: string;
}

export interface SshSessionOutput {
  seq: number;
  data: number[];
}

export interface StoredSessionSnapshot {
  snapshot: TerminalSnapshot;
  last_seq: number;
}

export type RemoteOsKind = "linux" | "macos" | "windows" | "unknown";

export interface SshImageUploadResult {
  remote_path: string;
  remote_os: RemoteOsKind;
}

export interface ClipboardImageResult {
  found: boolean;
  localPath?: string;
}


export interface UploadedSshKeyResult {
  key_id: string;
  file_name: string;
}

export interface SavedConnection {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  key_id?: string;
  key_name?: string;
  has_saved_password: boolean;
  use_keyboard_interactive: boolean;
  startup_script?: string;
  startup_script_ready_text?: string;
}

export interface KnownHostEntry {
  host: string;
  port: number;
  algorithm: string;
  fingerprint: string;
  public_key: string;
}

export type HostKeyCheckResult =
  | { status: "trusted" }
  | {
      status: "unknown" | "changed";
      algorithm: string;
      fingerprint: string;
      public_key: string;
      known_fingerprints?: string[];
      challenge_token: string;
    };

export async function sshConnect(
  host: string,
  port: number,
  auth: AuthConfig,
  cols: number,
  rows: number
): Promise<string> {
  return invoke<string>("ssh_connect", { host, port, auth, cols, rows });
}

export async function sshCheckHostKey(host: string, port: number): Promise<HostKeyCheckResult> {
  return invoke<HostKeyCheckResult>("ssh_check_host_key", { host, port });
}

export async function sshTrustHostKey(challengeToken: string): Promise<void> {
  return invoke("ssh_trust_host_key", { challengeToken });
}

export async function listKnownHosts(): Promise<KnownHostEntry[]> {
  return invoke<KnownHostEntry[]>("list_known_hosts");
}

export async function deleteKnownHost(host: string, port: number): Promise<void> {
  return invoke("delete_known_host", { host, port });
}

export async function sshWrite(sessionId: string, data: Uint8Array): Promise<void> {
  return invoke("ssh_write", { sessionId, data: Array.from(data) });
}

export async function sshResize(sessionId: string, cols: number, rows: number): Promise<void> {
  return invoke("ssh_resize", { sessionId, cols, rows });
}

export async function sshDisconnect(sessionId: string): Promise<void> {
  return invoke("ssh_disconnect", { sessionId });
}

export async function sshSessionExists(sessionId: string): Promise<boolean> {
  return invoke<boolean>("ssh_session_exists", { sessionId });
}

export async function getRuntimeInstanceId(): Promise<string> {
  return invoke<string>("get_runtime_instance_id");
}

export async function exitApplication(): Promise<void> {
  return invoke<void>("exit_application");
}

export async function listenAppExitRequested(callback: () => void): Promise<UnlistenFn> {
  return listen("app-exit-requested", callback);
}

export interface KeyboardLayoutEntry {
  unshifted: string;
  shifted: string | null;
  alt_gr: string | null;
  shifted_alt_gr: string | null;
  other: string[];
}

export type KeyboardLayoutMap = Record<string, KeyboardLayoutEntry[]>;

export async function getKeyboardLayoutMap(): Promise<KeyboardLayoutMap> {
  return invoke<KeyboardLayoutMap>("get_keyboard_layout_map");
}

export async function listenKeyboardLayoutChanged(
  callback: (layout: KeyboardLayoutMap) => void
): Promise<UnlistenFn> {
  return listen<KeyboardLayoutMap>("keyboard-layout-changed", (event) => {
    callback(event.payload);
  });
}

export async function sshGetSessionOutput(
  sessionId: string
): Promise<Array<{ seq: number; data: Uint8Array }>> {
  const result = await invoke<SshSessionOutput[]>("ssh_get_session_output", { sessionId });
  return result.map((chunk) => ({
    seq: chunk.seq,
    data: new Uint8Array(chunk.data),
  }));
}

export async function sshStoreSessionSnapshot(
  sessionId: string,
  snapshot: TerminalSnapshot,
  lastSeq: number
): Promise<void> {
  return invoke("ssh_store_session_snapshot", {
    sessionId, snapshot: encodeTerminalSnapshot(snapshot), lastSeq,
  });
}

export async function sshGetSessionSnapshot(
  sessionId: string
): Promise<StoredSessionSnapshot | null> {
  const stored = await invoke<unknown>("ssh_get_session_snapshot", { sessionId });
  if (!stored || typeof stored !== "object" || !("snapshot" in stored) ||
      !("last_seq" in stored) || typeof stored.last_seq !== "number" ||
      !Number.isSafeInteger(stored.last_seq) || stored.last_seq < 0) return null;
  const snapshot = decodeTerminalSnapshot(stored.snapshot);
  return snapshot ? { snapshot, last_seq: stored.last_seq } : null;
}

export interface TerminalPathResolution {
  source: string;
  target: string;
}

export async function resolveTerminalPaths(
  kind: "ssh" | "local",
  sessionId: string,
  paths: string[],
): Promise<TerminalPathResolution[]> {
  return invoke("terminal_resolve_paths", { kind, sessionId, paths });
}

export async function sshUploadClipboardImage(
  sessionId: string,
  data: Uint8Array
): Promise<SshImageUploadResult> {
  if (data.byteLength > MAX_CLIPBOARD_IMAGE_BYTES) {
    throw new Error("Clipboard image exceeds 10 MiB");
  }
  return invoke<SshImageUploadResult>("ssh_upload_clipboard_image", {
    sessionId,
    data,
  });
}

export async function sshUploadClipboardImageFromLocalPath(
  sessionId: string,
  localPath: string
): Promise<SshImageUploadResult> {
  return invoke<SshImageUploadResult>("ssh_upload_clipboard_image_from_local_path", {
    sessionId,
    localPath,
  });
}

export async function uploadSshKey(
  fileName: string,
  data: Uint8Array,
  host: string,
  port: number,
  username: string
): Promise<UploadedSshKeyResult> {
  if (data.byteLength > MAX_SSH_KEY_BYTES) {
    throw new Error("SSH key file exceeds 1 MiB");
  }
  return invoke<UploadedSshKeyResult>("upload_ssh_key", {
    fileName,
    data,
    host,
    port,
    username,
  });
}
export async function deleteUploadedSshKey(keyId: string): Promise<void> {
  return invoke("delete_uploaded_ssh_key", { keyId });
}

export async function listPendingUploadedSshKeys(): Promise<string[]> {
  return invoke<string[]>("list_pending_uploaded_ssh_keys");
}

export async function acknowledgeUploadedSshKey(keyId: string): Promise<void> {
  return invoke("acknowledge_uploaded_ssh_key", { keyId });
}

export async function listenSshData(
  sessionId: string,
  callback: (data: Uint8Array, seq: number) => void
): Promise<UnlistenFn> {
  return listen<SshDataEvent>(`ssh-data-${sessionId}`, (event) => {
    callback(new Uint8Array(event.payload.data), event.payload.seq);
  });
}

export async function listenSshExit(
  sessionId: string,
  callback: () => void
): Promise<UnlistenFn> {
  return listen<SshSessionExitEvent>(`ssh-exit-${sessionId}`, () => {
    callback();
  });
}

export async function loadConnections(): Promise<SavedConnection[]> {
  return invoke<SavedConnection[]>("load_connections");
}

export async function saveConnection(connection: SavedConnection, password?: string): Promise<void> {
  return invoke("save_connection", { connection, password });
}


export async function deleteConnection(id: string): Promise<void> {
  return invoke("delete_connection", { id });
}

export async function readClipboardImage(): Promise<ClipboardImageResult> {
  return invoke<ClipboardImageResult>("read_clipboard_image");
}

export async function setKeepScreenOn(enabled: boolean): Promise<void> {
  return invoke("set_keep_screen_on", { enabled });
}

export async function setKeyboardVisible(visible: boolean): Promise<void> {
  return invoke("set_keyboard_visible", { visible });
}

export interface SftpDirEntry {
  name: string;
  is_dir: boolean;
  size: number;
  mtime: number;
}

export interface SftpFileContent {
  path: string;
  content_base64: string;
  version: string | null;
  size: number;
}

export interface SavedFileCopy {
  path: string;
  version: string | null;
}

export interface SftpDownloadedFile {
  remote_path: string;
  local_path: string;
  size: number;
}

export type SftpUploadSelectionKind = "files" | "folder";

export interface SftpUploadedItem {
  name: string;
  remote_path: string;
  size: number;
  is_dir: boolean;
}

export interface SftpUploadFailure {
  name: string;
  error: string;
}

export interface SftpUploadResult {
  uploaded: SftpUploadedItem[];
  failed: SftpUploadFailure[];
}

export async function sftpUpload(
  sessionId: string,
  remoteDir: string,
  selectionKind: SftpUploadSelectionKind,
  originId: string
): Promise<SftpUploadResult | null> {
  return invoke<SftpUploadResult | null>("sftp_upload", {
    sessionId, remoteDir, selectionKind, originId,
  });
}

export async function localUpload(
  sessionId: string,
  path: string,
  selectionKind: SftpUploadSelectionKind,
  originId: string
): Promise<SftpUploadResult | null> {
  return invoke<SftpUploadResult | null>("local_upload", {
    sessionId, path, selectionKind, originId,
  });
}

export const MAX_SFTP_READ_BYTES = 2 * 1024 * 1024;
export const MAX_SFTP_DOWNLOAD_BYTES = 200 * 1024 * 1024;

export async function previewCacheAcquire(localPath: string): Promise<boolean> {
  return invoke<boolean>("preview_cache_acquire", { localPath });
}

export async function previewCacheRelease(localPath: string): Promise<void> {
  return invoke("preview_cache_release", { localPath });
}

export async function sftpListDir(
  sessionId: string,
  path: string
): Promise<SftpDirEntry[]> {
  return invoke<SftpDirEntry[]>("sftp_list_dir", { sessionId, path });
}

export async function sftpReadFile(
  sessionId: string,
  path: string
): Promise<SftpFileContent> {
  return invoke<SftpFileContent>("sftp_read_file", { sessionId, path });
}

export async function sftpSaveCopy(
  sessionId: string,
  path: string,
  content: string,
  expectedContent: string
): Promise<SavedFileCopy> {
  return invoke<SavedFileCopy>("sftp_save_copy", { sessionId, path, content, expectedContent });
}
export async function sftpDownloadFile(
  sessionId: string,
  remotePath: string
): Promise<SftpDownloadedFile> {
  return invoke<SftpDownloadedFile>("sftp_download_file", {
    sessionId,
    remotePath,
  });
}

export async function sftpHomeDir(sessionId: string): Promise<string> {
  return invoke<string>("sftp_home_dir", { sessionId });
}

export async function sftpCreateDir(sessionId: string, path: string): Promise<void> {
  return invoke<void>("sftp_create_dir", { sessionId, path });
}

export async function sftpCreateFile(sessionId: string, path: string): Promise<void> {
  return invoke<void>("sftp_create_file", { sessionId, path });
}

export async function sftpRemovePath(
  sessionId: string,
  path: string,
  originId: string
): Promise<void> {
  return invoke<void>("sftp_remove_path", { sessionId, path, originId });
}

export async function sftpDownloadToDir(
  sessionId: string,
  remotePath: string,
  destinationPath?: string | null
): Promise<SftpDownloadedFile> {
  return invoke<SftpDownloadedFile>("sftp_download_to_dir", {
    sessionId,
    remotePath,
    destinationPath: destinationPath ?? null,
  });
}

export async function sftpDownloadFolder(
  sessionId: string, remotePath: string, destinationPath: string, originId: string
): Promise<SftpDownloadedFile> {
  return invoke<SftpDownloadedFile>("sftp_download_folder", { sessionId, remotePath, destinationPath, originId });
}

export async function localHomeDir(): Promise<string> {
  return invoke<string>("local_home_dir");
}

export async function localCreateDir(path: string): Promise<void> {
  return invoke<void>("local_create_dir", { path });
}

export async function localCreateFile(path: string): Promise<void> {
  return invoke<void>("local_create_file", { path });
}

export async function localRemovePath(path: string, originId: string): Promise<void> {
  return invoke<void>("local_remove_path", { path, originId });
}

export async function localListDir(path: string): Promise<SftpDirEntry[]> {
  return invoke<SftpDirEntry[]>("local_list_dir", { path });
}

export async function localReadFile(path: string): Promise<SftpFileContent> {
  return invoke<SftpFileContent>("local_read_file", { path });
}

export async function localSaveCopy(
  path: string,
  content: string,
  expectedContent: string
): Promise<SavedFileCopy> {
  return invoke<SavedFileCopy>("local_save_copy", { path, content, expectedContent });
}

/** System clipboard plain text for terminal copy and paste shortcuts. */
export async function readClipboardText(): Promise<string | null> {
  return invoke<string | null>("read_clipboard_text");
}

export async function writeClipboardText(text: string): Promise<void> {
  return invoke<void>("write_clipboard_text", { text });
}

export async function localDownloadFile(path: string): Promise<SftpDownloadedFile> {
  return invoke<SftpDownloadedFile>("local_download_file", { path });
}

export async function localDownloadToDir(
  path: string,
  destinationPath?: string | null
): Promise<SftpDownloadedFile> {
  return invoke<SftpDownloadedFile>("local_download_to_dir", {
    path,
    destinationPath: destinationPath ?? null,
  });
}

export async function localDownloadFolder(path: string, destinationPath: string, originId: string): Promise<SftpDownloadedFile> {
  return invoke<SftpDownloadedFile>("local_download_folder", { path, destinationPath, originId });
}

/** Open a native save dialog pre-filled with the download file name. */
export async function chooseDownloadSavePath(
  defaultFileName: string
): Promise<string | null> {
  const result = await save({
    defaultPath: defaultFileName,
    title: "Save download as",
  });
  return result ?? null;
}

/** Choose the parent directory; the backend creates a unique folder inside it. */
export async function chooseDownloadDirectory(): Promise<string | null> {
  const result = await open({ directory: true, multiple: false, title: "Choose where to save folder" });
  return result ?? null;
}

/** Sanitize a remote/server-supplied file name before using it as a save-dialog default. */
export function sanitizeDownloadDialogFileName(name: string): string {
  const windows = navigator.userAgent.includes("Windows");
  let safe = [...name]
    .filter((ch) => {
      const code = ch.codePointAt(0)!;
      if (code < 0x20 || code === 0x7f || ch === "/") return false;
      return !windows || !"\\:*?\"<>|".includes(ch);
    })
    .join("");
  if (windows) {
    safe = safe.replace(/[ .]+$/u, "");
    const stem = safe.split(".", 1)[0]?.toUpperCase();
    if (stem && /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/u.test(stem)) safe = `_${safe}`;
  }
  return !safe || safe === "." || safe === ".." ? "download" : safe;
}

export interface DownloadProgressEvent {
  path: string;
  transferred: number;
  total: number | null;
  originId: string | null;
}

export interface UploadProgressEvent {
  originId: string;
  sessionId: string;
  phase: "preparing" | "uploading" | "finishing";
  name: string;
  transferred: number;
  total: number | null;
  fileIndex: number;
  fileCount: number;
}

export async function listenUploadProgress(
  callback: (event: UploadProgressEvent) => void
): Promise<UnlistenFn> {
  return listen<UploadProgressEvent>("sftp-upload-progress", (event) => {
    callback(event.payload);
  });
}

export async function listenDownloadProgress(
  callback: (event: DownloadProgressEvent) => void
): Promise<UnlistenFn> {
  return listen<DownloadProgressEvent>("sftp-download-progress", (event) => {
    callback(event.payload);
  });
}

export interface RemoveProgressEvent {
  path: string;
  originId: string;
  phase: "scanning" | "deleting";
  deleted: number;
  total: number | null;
  current: string;
}
export async function listenRemoveProgress(
  callback: (event: RemoveProgressEvent) => void
): Promise<UnlistenFn> {
  return listen<RemoveProgressEvent>("sftp-remove-progress", (event) => {
    callback(event.payload);
  });
}

export async function localShellStart(cols: number, rows: number): Promise<string> {
  return invoke<string>("local_shell_start", { cols, rows });
}

export async function localShellWrite(sessionId: string, data: Uint8Array): Promise<void> {
  return invoke("local_shell_write", { sessionId, data: Array.from(data) });
}

export async function localShellResize(sessionId: string, cols: number, rows: number): Promise<void> {
  return invoke("local_shell_resize", { sessionId, cols, rows });
}

export async function localShellDisconnect(sessionId: string): Promise<void> {
  return invoke("local_shell_disconnect", { sessionId });
}

interface LocalShellDataChunkPayload {
  seq: number;
  data: number[];
}

export interface LocalShellDataChunk {
  seq: number;
  data: Uint8Array;
}

export async function localShellGetOutput(
  sessionId: string,
  afterSeq: number,
): Promise<LocalShellDataChunk[]> {
  const chunks = await invoke<LocalShellDataChunkPayload[]>("local_shell_get_output", {
    sessionId,
    afterSeq,
  });
  return chunks.map((chunk) => ({ seq: chunk.seq, data: new Uint8Array(chunk.data) }));
}

export async function listenLocalData(
  sessionId: string,
  callback: (chunk: LocalShellDataChunk) => void
): Promise<UnlistenFn> {
  return listen<LocalShellDataChunkPayload>("local-data-" + sessionId, (event) => {
    callback({ seq: event.payload.seq, data: new Uint8Array(event.payload.data) });
  });
}

export async function listenLocalExit(
  sessionId: string,
  callback: () => void
): Promise<UnlistenFn> {
  return listen(`local-exit-${sessionId}`, () => {
    callback();
  });
}


export async function checkVoiceInputPermissions(): Promise<{ microphone?: VoicePermissionState }> {
  return invoke<{ microphone?: VoicePermissionState }>("check_voice_input_permissions");
}

export async function requestVoiceInputPermissions(): Promise<{ microphone?: VoicePermissionState }> {
  return invoke<{ microphone?: VoicePermissionState }>("request_voice_input_permissions");
}

export async function listVoiceInputLanguages(): Promise<VoiceInputLanguage[]> {
  return invoke<VoiceInputLanguage[]>("list_voice_input_languages");
}

export async function startVoiceInput(languageTag: string): Promise<void> {
  return invoke("start_voice_input", { languageTag });
}

export async function stopVoiceInput(): Promise<void> {
  return invoke("stop_voice_input");
}

export async function cancelVoiceInput(): Promise<void> {
  return invoke("cancel_voice_input");
}

export async function listenVoiceInput(
  callback: (event: VoiceInputEvent) => void
): Promise<UnlistenFn> {
  const handler = (event: Event) => {
    callback((event as CustomEvent<VoiceInputEvent>).detail);
  };
  window.addEventListener(VOICE_INPUT_EVENT, handler);
  return () => window.removeEventListener(VOICE_INPUT_EVENT, handler);
}
