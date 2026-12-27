# Appended to linuxdeploy's GTK plugin at build time, before Tauri signs the
# AppImage. Keep a fallback for X11-only systems without a Wayland client.
client=libwayland-client.so.0
if [[ -f "$APPDIR/usr/lib/$client" ]]; then
    mkdir -p "$APPDIR/usr/lib/wayland-fallback"
    mv "$APPDIR/usr/lib/$client" "$APPDIR/usr/lib/wayland-fallback/"
fi

# The GTK plugin otherwise overwrites even an explicit backend preference.
sed -i '/^export GDK_BACKEND=x11/d' "$HOOKFILE"
cat >> "$HOOKFILE" <<'REDTERM_LAUNCH'
if [[ -n "${WAYLAND_DISPLAY:-}${WAYLAND_SOCKET:-}" && "${GDK_BACKEND:-}" != x11* ]]; then
    export GDK_BACKEND="${GDK_BACKEND:-wayland,x11}"
    # Native GTK gets the scale from the compositor, including on restart.
    unset GDK_SCALE
fi

# Mesa is loaded from the host. Prefer its matching Wayland client, even
# under XWayland, without preloading libraries into terminal subprocesses.
lib="$APPDIR/usr/lib"
client=libwayland-client.so.0
if [[ ! -f "/usr/lib/$client" && ! -f "/usr/lib64/$client" &&
      ! -f "/usr/lib/$(uname -m)-linux-gnu/$client" ]]; then
    lib="$lib:$lib/wayland-fallback"
fi
export LD_LIBRARY_PATH="$lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"

# The packaged WebKit helpers use paths relative to usr. Launch directly
# so the generic AppRun does not set PYTHONHOME for every local shell.
cd "$APPDIR/usr"
exec "$APPDIR/usr/bin/redterm" "$@"
REDTERM_LAUNCH
