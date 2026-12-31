# Signing material (not committed)

Nothing in this directory is in git: the certificate and the provisioning profile stay on the
machine that builds the app (`.gitignore` at the repository root covers `profiles/`, `*.p8`,
`*.p12` and `*.provisionprofile`).

- `clemlab-code-remote.provisionprofile` — a macOS **Development** profile (sandbox APNs,
  `aps-environment = development`) or a **Developer ID** profile (production APNs) for the App ID
  `com.clemlab.code.remote` with the *Push Notifications* capability enabled. `bundle.macOS.files`
  copies it into the bundle as `Contents/embedded.provisionprofile`.
- The `.p8` APNs provider key does **not** live here: it goes into the platform's secrets file
  (`platform_services_apns_key` in `~/.config/clemlab-aicp/secrets.yml`), which the deploy role
  writes to `/run/secrets/apns/key`.

An ad-hoc signature carrying `aps-environment` without a profile makes the app unlaunchable
(`Launchd job spawn failed`), which is why `Entitlements.plist` is opt-in — it is passed on the
command line together with the profile:

```bash
# the certificate is imported in the login keychain first
cargo tauri build --bundles app --config '{
  "build": {"beforeBuildCommand": ""},
  "bundle": {"macOS": {
    "signingIdentity": "Developer ID Application: <Company> (<TEAMID>)",
    "entitlements": "Entitlements.plist",
    "files": {"profiles/clemlab-code-remote.provisionprofile": "embedded.provisionprofile"}}}}'
```

Then check that the entitlement and the profile really made it into the bundle:

```bash
APP="src-tauri/target/release/bundle/macos/Clemlab Code Remote.app"
codesign -d --entitlements - "$APP"
security cms -D -i "$APP/Contents/embedded.provisionprofile" | grep -A 2 aps-environment
```
