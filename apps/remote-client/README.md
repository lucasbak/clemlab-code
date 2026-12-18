# Clemlab Code Remote (Tauri 2 shell)

Native macOS (and later iOS) wrapper around the shared `remote-ui` web client.

- Frontend: `apps/vscode/remote-ui` (built with Vite; `tauri.conf.json` points
  `frontendDist` at `../../vscode/remote-ui/dist`).
- Backend: `src-tauri` (Rust, Tauri 2). No commands are exposed yet — the UI
  talks to the bridge directly over HTTPS/WSS.

## Prerequisites

1. The bridge is armed in VS Code on the host machine
   (`Clemlab Code: Remote: Arm Remote Control`) and reachable at
   `https://<host>:8899/health`.
2. The internal CA that signed the bridge certificate is trusted by macOS
   (System keychain or Keychain Access → Always Trust). WKWebView refuses
   otherwise.

## Run

```bash
cd apps/remote-client
bun run dev          # tauri dev, starts the Vite dev server on :25464
bun run build:app    # release .app bundle (unsigned)
bun run build        # release .app + .dmg
```

## Notes

- `bun run build` runs `bun run build` in `apps/vscode/remote-ui` first, so the
  embedded bundle always matches the current protocol.
- iOS support needs an Apple Developer Program team for signing and APNs; the
  Rust targets (`aarch64-apple-ios`, `aarch64-apple-ios-sim`) are already
  installed on `studio`.
