# Shared wgpu terminal renderer

The desktop and mobile apps load this Rust module inside each terminal WebView. Linux, Windows, macOS, Android and iOS use the same Wasm, WGSL, ANSI parser and input paths. The renderer tries WebGPU first, then wgpu’s WebGL 2 backend on a fresh canvas. Neither path opens another window, spawns a shell or moves a session.

## Automatic rendering

Desktop installers include wgpu. New Linux desktop profiles start with **Settings → Terminal → GPU acceleration (wgpu)** enabled. Windows, macOS and GPU-enabled mobile builds start on Canvas. Saving an unrelated setting leaves an absent renderer preference unset. Explicit on and off choices survive upgrades, including a saved `false` from an earlier preview. A malformed value selects Canvas. Canvas-only builds omit the switch and Wasm module and keep the stored preference intact.

Canvas stays available while the renderer checks the device. A detached 2×2 surface must produce a blue glyph over a red cell and a green background. This detects missing ink, wrong orientation and opaque blank output. WebGPU also needs an observable device-loss signal. Module loading, device creation and frame verification each have a five-second timeout. Hiding or closing a pane cancels its pending request, and any device that finishes late is released.

The settings panel reports the backend ready for each visible pane. Images, text selection and complex text can temporarily use Canvas while the device stays ready. If the last backend produces incorrect test pixels or a running device fails, the pane repaints on Canvas and retries once after 1.5 seconds. Both cases share one retry per pane. Missing adapters, timeouts and repeated failures stay on Canvas. **Retry GPU** retries only failed visible panes. Turning acceleration off releases active surfaces and cancels pending recovery. These operations leave the shell and scroll position intact.

## Building

Use the usual RedTerm platform dependencies. Add the Rust target and a CLI matching the version of wasm-bindgen in Cargo.lock.

```sh
rustup target add wasm32-unknown-unknown
cargo install wasm-bindgen-cli --version '=0.2.130' --locked
bun install --frozen-lockfile
bun run desktop:build --no-bundle
```

Run each mobile build on a host with its usual SDK and signing configuration.

```sh
bun run build:wgpu android --debug --target aarch64
bun run build:wgpu ios --debug
```

Running `bun run build:wgpu` without a platform only generates the ignored bindings in `src/lib/terminal/wasm/`. For frontend development use `VITE_REDTERM_WGPU=1` after generating them. Tauri also needs the `src-tauri/tauri.wgpu.conf.json` overlay so the WebView can load same-origin Wasm and compile it without enabling arbitrary JS evaluation. The desktop build script supplies both the overlay and the target-specific default. `bun run build:wgpu desktop` and `bun run desktop:build` use the same path. The startup update check follows the user setting for either renderer.

Use `bun run desktop:build:canvas` to omit the module and the Wasm CSP overlay. The standalone `build:desktop` frontend and regular mobile builds also omit the module unless explicitly enabled. Set `REDTERM_WASM_TARGET_DIR` to keep the Wasm build cache separate from the native Cargo target directory.

The manual **wgpu build check** workflow compiles the desktop application on Linux, Windows and macOS. The Linux job also compares the Wasm bytes in the desktop and mobile frontends and checks that the Canvas-only frontend omits the module. This workflow has read-only repository access and does not publish installers or updates.

## Experimental multi-region rendering

This experiment is off by default. To try it, set `VITE_REDTERM_WGPU_REGIONS=1` when building the wgpu preview, then check that GPU acceleration is enabled in Settings. The same build flag works for the mobile frontend.

```sh
VITE_REDTERM_WGPU_REGIONS=1 bun run desktop:build --no-bundle
```

The feature targets scattered updates such as independent counters. Use the ordinary small overlay for nearby changes. After three eligible frames, the renderer seeds an RGBA texture on the GPU. The next frame loads that texture and draws up to four groups of clipped rectangles in one instanced draw. Each group clears its own bounds, then paints backgrounds, glyphs and the cursor in that order. The final pass still presents the entire texture. A reduction in uploads or glyph shading does not guarantee a reduction in WebView CPU time.

- The extra texture is limited to 24 MiB per active pane. Each enabled GPU renderer also has a 448 KiB instance buffer. A regular wgpu build skips the additional pipelines, buffer and damage tracking.
- A patch record contains seven 32-bit words. The first four use the ordinary cell layout. Word five holds the absolute viewport cell index and two high bits selecting background, ink, cursor or clear. The last two words store the lower and upper pixel bounds as packed pairs of unsigned 16-bit values.
- During sparse draws the retained texture is authoritative and the full vertex buffer can become stale. Resume direct rendering with one full upload from the CPU mirror. A resize, scroll, incompatible layout, excessive damage, font change or suspension leaves the retained path.
- Before enabling this by default, compare identical output at a fixed cadence with and without the feature. Include the final present in CPU measurements. Compare the full RGBA output during scattered writes, cursor movement, wide glyphs, scroll and the transition back to a full upload.

## Linux output pacing

The Linux desktop coalesces sustained scrolling on GPU surfaces of at least 2,097,152 device pixels. After 500 ms of scrolling the target interval between scheduled paints increases from 80 to 112 ms. Small patches and Canvas retain the normal scroll interval. Input, incomplete synchronized output and terminal queries bypass coalescing. A continuation of an 8 ms parser slice goes directly to the next animation frame. It does not start a new burst.

All Linux desktop panes in one WebView share a timer for deferred output. When the first pane is due, others waiting at the same cadence can join up to half an interval early. An advance of more than 3 ms starts a four-interval cooldown for that pane. Both Canvas and wgpu use this queue. Each pane parses its own data, and typing or closing a pane removes its pending entry. Blinking cursors also share a 530 ms timer. The last subscriber releases it.

To measure the effect, replay identical output in two visible panes with staggered start times. Count WebKitGTK draw signals for the whole view and paints per pane separately. Check that both panes receive the entire stream, compare the final pixels, then close one pane during a burst and query the cursor position in the other.

WebKitGTK uses the themed scrollbar thumb in the four pixels of outer padding. This avoids the repeated compositions seen for several seconds after a programmatic scroll with native overlay scrollbars. Verify the final cell at the right edge, mouse selection, scrollbar dragging and scrollback after changing the padding or the scrollbar width.

## Frame ownership

- The ANSI parser records one half-open column range per dirty screen row. Writes in any order expand the range until the frame is consumed. Wide characters include their trailing cell. Inserting and deleting characters invalidate the rest of the line. Only read a range for a row in the current dirty set, using the buffer index after subtracting scrollback.
- A retained text frame checks these ranges for OSC 66 and compares only the affected cells. Canvas also updates only the changed parts of its row snapshots. A plain set without column metadata still requests a whole-row comparison. Redrawing after invalidation, moving the viewport or repacking the glyph atlas ignores the ranges. The renderer still accounts for glyph overhang and both cursor positions when computing pixel damage.
- Terminal.svelte computes the viewport and cursor once. CanvasRenderer provides the same font shaping, width, Powerline and decoration routines to both paths. A small 2D scratch canvas rasterizes cache misses. Only the bounds containing ink are uploaded, including overhanging pixels.
- WgpuSurface stores each cell in 16 bytes. The vertex fetcher expands four unsigned 16-bit atlas values and two signed 16-bit bearings for the shader. The background retains all 32 bits, including the default-color flag. The shader paints backgrounds before glyphs so ink can extend outside a cell. Cursor changes only update uniforms. A full atlas causes one repack from the visible viewport.
- For separate edits, the renderer can split a transfer at the widest unchanged gap. It skips a gap of at least 64 cells when that saves half the span, or any gap of at least 1,024 cells (16 KiB). Both writes use the same submission.
- When the top row moves up through the viewport, the renderer looks up the new first row in the last frame. If the geometry is stable and the device-pixel row height is integral, it slides the vertex buffer window by that many rows. It checks every shifted cell for edits and uploads the new bottom rows. At the end of the buffer it writes the full viewport back to the beginning to retain drawing order. The window offset in grid slot 7 is measured in cells. Rust adds it to the final upload and vertex slice and replaces it with the first visible row in the shader uniform. The separate writeCells call takes an absolute offset.
- Scrolling still presents the full surface. Resizing, a changed vertical offset, or a fractional row height during a viewport move requires fresh cell geometry.
- After three consecutive small changes, the WebView can capture one completed wgpu frame as a static background. A smaller wgpu surface covers the union of subsequent changes, including previous cursor locations and neighbouring glyph ink. Damage includes the old and new glyph bounds, the cell background, and a device pixel for rounding. As a text line grows, the right edge can round up in eight-column steps within the patch budget. Its vertex buffer starts at the first visible row with one extra row on each side for overhang. The background stays unchanged until the surface grows beyond the area budget, the viewport changes or a complex frame requires Canvas.
- The patch edges must land on both CSS and device pixel boundaries. When the backing size would resample the patch or a fractional scale places the pane between device pixels, the full wgpu canvas stays visible.
- A newer paint, resize, suspend, or teardown invalidates a pending capture. A separate 1×1 alpha sample detects transparent captures before they can overwrite the background. Failed captures keep the direct wgpu path. Transient failures can retry after a cooldown. Never depend on contents left in the swapchain after presentation.
- Selection, images, OSC 66, oversized grids, unavailable graphics devices and context loss use the existing 2D path. Plain text can use wgpu again after a complex frame. Hidden panes release their GPU resources. The WebView subscribes to the configured WebGPU device's loss promise and uncaptured errors. Destroying a pane detaches its callbacks.
- The two canvas elements have separate contexts. Inspect the visible canvas for `data-renderer="wgpu-webgpu"` or `data-renderer="wgpu-webgl2"`. The 2D canvas has no renderer attribute. When both canvases are visible, the smaller wgpu canvas is updating the changed area over the static background.

## Device checks

Start with an empty profile, then with acceleration manually disabled. Confirm the choice survives a restart and that a Canvas-only build excludes Wasm. Disconnect the active GPU context twice, allowing the first recovery to finish. Confirm that the second failure remains on Canvas until manual retry. Repeat while hiding a tab and when disabling acceleration during recovery. Verify that other panes stay connected and remain responsive.

Compare the same font, scale and PTY dimensions. Check Korean IME, Powerline, cursor blink, wide glyphs, scrollback, text selection, image display, resize, tab switches, context loss, and mobile background/foreground. Confirm the SSH session stays connected. Test actual WebViews on each target before enabling the renderer by default. Use a compositor screenshot to verify the final frame. At 125% zoom, compare 592px and 590px wide panes with the full wgpu path and check neighbouring glyphs after changing a single cell. Exercise an idle device loss and confirm that the visible canvas returns to 2D without waiting for input.
