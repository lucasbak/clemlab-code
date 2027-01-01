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

## Platform mode (P2c, ADR-0040)

By default the app is the *local* client: the bundled `remote-ui` talks to the
extension's bridge on a workstation (pairing, device token).

Pointed at a platform, the same app is a **platform client**: the window loads
the platform's own `/code/app/` — the bundle the dashboard serves, in the same
WKWebView — so the session cookie, the machine picker, the relay, attachments
and push are the dashboard's, unchanged. The app holds no credential of its
own: the platform session lives in the webview's cookie store, and the
platform's page is given no Tauri API (no capability names a remote origin).

```bash
# macOS: the app's config directory is ~/Library/Application Support/com.clemlab.code.remote
mkdir -p "$HOME/Library/Application Support/com.clemlab.code.remote"
echo '{"url": "https://builder22.clemlab.internal"}' \
  > "$HOME/Library/Application Support/com.clemlab.code.remote/platform.json"
```

Restart the app: it opens `https://builder22.clemlab.internal/code/app/` and
signs in on the platform's own page. Delete `platform.json` to go back to the
local bridge client. The user agent carries `ClemlabCodeRemote/<version>` so the
machine's audit trail says *App · macOS* rather than *Safari · macOS*.

### Notifications (APNs, ADR-0041)

A WKWebView has no Web Push, so the app is notified by APNs, not by the browser's
push. The platform's half is built: the provider key (`CLEMLAB_CODE_APNS_KEY_FILE`
`/run/secrets/apns/key`, `_KEY_ID`, `_TEAM_ID`), the device registry
(`orch.code_push_device`), the routes (`POST /code/v1/push/apns` and
`.../apns/unregister`) and the dashboard hops. The notification carries
`url: clemlabcode://machine/<id>`.

The page side is done: in platform mode the shell reads the token and injects it as
`window.__clemlabApns` (an initialization script, so the page sees it before its own
code runs and no Tauri IPC is exposed to the platform's origin); the remote UI reports
it to `/code/app/api/push/apns` with the platform session and the Environment panel
says what the platform answered.

The shell's half is in `src-tauri/src/apns.m` (compiled by `build.rs`, linked against
`UserNotifications` and `Security`), called from `setup` in platform mode only:

1. `UNUserNotificationCenter` asks for permission, then the application registers for
   remote notifications. The app delegate is a proxy: it answers the registration
   callbacks and forwards everything else to Tauri's own delegate;
2. the device token (lowercase hex, and `sandbox` or `production` from the
   `aps-environment` entitlement) goes to `<app config dir>/apns.json` —
   `{"token": "<hex>", "environment": "production" | "sandbox"}` — or
   `{"error": "<reason>"}` when there is none (no permission, an unsigned build, APNs
   itself). That file is the whole contract: `apns_script()` in `src-tauri/src/lib.rs`
   validates the token (64–200 lowercase hex digits) and injects
   `window.__clemlabApns = { token, topic: "com.clemlab.code.remote", environment }`,
   then the window reloads. No file or a malformed one is simply no token;
3. the `clemlabcode://` URL scheme (`CFBundleURLTypes` in `src-tauri/Info.plist`) opens
   `<platform>/code/app/?machine_id=<id>` in the window when a notification is clicked
   — both the notification's `url` and a link clicked in Safari arrive through
   `RunEvent::Opened` (the page already picks the machine from that parameter).

`<app config dir>/app.log` records the mode the app started in, the deep links it
opened and the APNs outcome — a bundled app launched from Finder has no stderr anyone
can read.

An unsigned or ad-hoc build registers and APNs answers with an error, which the
Environment panel shows; `src-tauri/Entitlements.plist` holds `aps-environment` for
the day an Apple Developer Program team signs the app (see the comment there: an
ad-hoc build carrying it does not launch at all).

iOS uses the same `apns.m`: the generated Xcode project (`gen/apple`, gitignored)
already points at `clemlab-code-remote_iOS/clemlab-code-remote_iOS.entitlements`, and
that file carries `aps-environment: development` — `cargo tauri ios init` regenerates
the project from scratch, so re-apply it after a re-init. A simulator build embeds the
entitlement in the binary's `__TEXT,__entitlements` section (xcodebuild's *simulated*
entitlements; `codesign -d --entitlements -` shows an empty dict there, which is
normal), a device build needs the team (`bundle.iOS.developmentTeam`) and a development
profile.

## Notes

- `bun run build` runs `bun run build` in `apps/vscode/remote-ui` first, so the
  embedded bundle always matches the current protocol.
- iOS support needs an Apple Developer Program team for signing and APNs; the
  Rust targets (`aarch64-apple-ios`, `aarch64-apple-ios-sim`) are already
  installed on `studio`.
