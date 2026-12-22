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

## Sharing a conversation

Arming the bridge only makes the host reachable — it shares nothing on its own.
Every open conversation has its own **Remote** switch (the chip in the chat
header). Only conversations with the switch on are sent to paired devices, and
requests aimed at any other conversation are refused by the bridge.

- Turning a switch on arms the bridge if it is not listening yet, and opens the
  pairing panel the first time there is no paired device.
- Turning off the last shared conversation releases a bridge that only the
  switches had armed. A bridge armed with `Clemlab Code: Remote: Arm Remote
  Control` stays up.
- A conversation started from a paired device is shared from the start, so the
  device that created it can keep driving it.
- The remote window is a mirror of the extension for the shared conversations
  only: its tab strip, history list, focused-conversation state, streaming
  updates and RPC surface cover exactly the conversations with the switch on.
  History and other host-level RPCs are not exposed to paired devices, and a
  conversation that is not shared streams nothing — not even its length.
- The switch is a property of the live conversation: a window reload shares
  nothing until you switch a conversation on again.

## Notes

- `bun run build` runs `bun run build` in `apps/vscode/remote-ui` first, so the
  embedded bundle always matches the current protocol.
- iOS support needs an Apple Developer Program team for signing and APNs; the
  Rust targets (`aarch64-apple-ios`, `aarch64-apple-ios-sim`) are already
  installed on `studio`.
