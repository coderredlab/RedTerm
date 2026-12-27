// @ts-ignore Bun supplies this module at test time.
import { expect, test } from "bun:test";
import { desktopUpdateError } from "./desktop-update-error";

test("explains missing dpkg separately from a failed or cancelled installer", () => {
  const missing = desktopUpdateError("dpkg-unavailable", "download");
  expect(missing).toContain("dpkg");
  expect(missing).toContain("AppImage");
  expect(desktopUpdateError("Failed to install package", "install")).toContain("package installer");
  expect(desktopUpdateError("Authentication failed or was cancelled", "install")).toContain("approval");
});

test("distinguishes network, package verification and local filesystem failures", () => {
  expect(desktopUpdateError(new Error("operation timed out"), "check")).toContain("timed out");
  expect(desktopUpdateError("Download request failed with status: 503 Service Unavailable", "download")).toContain("HTTP 503");
  expect(desktopUpdateError("The signature verification failed", "install")).toContain("blocked");
  expect(desktopUpdateError("Permission denied (os error 13)", "install")).toContain("write access");
  expect(desktopUpdateError("No space left on device", "install")).toContain("disk space");
  expect(desktopUpdateError("temp directory is not on the same mount point as the AppImage", "install")).toContain("same drive");
});

test("unknown errors preserve the failed step without displaying raw URLs, paths or keys", () => {
  for (const reason of ["private.jwt", "error sending request for url https://example.com/private.jwt",
    new Error("The signature private.jwt could not be decoded"), { message: "private.jwt" }]) {
    expect(desktopUpdateError(reason, "download")).not.toContain("private.jwt");
  }
  expect(desktopUpdateError(null, "check")).toContain("check");
  expect(desktopUpdateError(null, "download")).toContain("download");
  expect(desktopUpdateError(null, "install")).toContain("installed");
});
