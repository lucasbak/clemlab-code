/// Clemlab Code Remote — the Tauri shell around the shared `remote-ui` web client.
///
/// Two modes (P2c, ADR-0040):
///
/// - **local**: the bundled `remote-ui` talks to the extension's bridge on the workstation (pairing, device token),
///   exactly as before;
/// - **platform**: the window loads the platform's own `/code/app/` — the same bundle, the same session cookie, the
///   same relay, upload and push hops — so the app holds no credential of its own (the session lives in the webview's
///   own cookie store) and the platform's page gets no Tauri API (no capability names a remote origin).
///   `<app config dir>/platform.json`, `{"url": "https://platform.example"}`, selects it.
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

/// The user-agent token the remote UI recognises (P2c, ADR-0040): the machine's audit trail says App, not Safari.
const APP_UA_TOKEN: &str = concat!("ClemlabCodeRemote/", env!("CARGO_PKG_VERSION"));
/// A macOS WKWebView user agent, the browser part of it: the app's token goes after it.
const DESKTOP_UA: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";

/// The APNs topic the platform notifies: the app's own bundle id (ADR-0041). The platform pins the same value, so a
/// device registered for anything else is refused there.
const APNS_TOPIC: &str = "com.clemlab.code.remote";

/// The device token APNs gave this install (P2c, ADR-0041): `<app config dir>/apns.json`, written by the native half
/// once `registerForRemoteNotifications` has answered — `{"token": "<hex>", "environment": "production"|"sandbox"}`.
/// It reaches the platform's page as `window.__clemlabApns` through an initialization script: the page sees it before
/// any of its own code runs, and no Tauri IPC is exposed to the platform's origin. No file (an unsigned build, a
/// refused permission) or a malformed one means no token, and the page offers no notification controls.
fn apns_script(app: &tauri::App) -> Option<String> {
	let dir = app.path().app_config_dir().ok()?;
	let text = std::fs::read_to_string(dir.join("apns.json")).ok()?;
	let value: serde_json::Value = serde_json::from_str(&text).ok()?;
	let token = value.get("token")?.as_str()?;
	// Only a device token ever reaches the page: the same shape the remote UI accepts (64–200 lowercase hex digits).
	if !(64..=200).contains(&token.len()) || !token.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
		return None;
	}
	let environment = match value.get("environment").and_then(|v| v.as_str()) {
		Some("sandbox") => "sandbox",
		_ => "production",
	};
	let device = serde_json::json!({ "token": token, "topic": APNS_TOPIC, "environment": environment });
	Some(format!("window.__clemlabApns = {device};"))
}

/// The platform this install drives, if any: `<app config dir>/platform.json` holding `{"url": "https://host"}`.
/// A missing or malformed file, or a URL that is not https, leaves the app in local mode.
fn platform_url(app: &tauri::App) -> Option<tauri::Url> {
	let dir = app.path().app_config_dir().ok()?;
	let text = std::fs::read_to_string(dir.join("platform.json")).ok()?;
	let value: serde_json::Value = serde_json::from_str(&text).ok()?;
	let base = value.get("url")?.as_str()?.trim().trim_end_matches('/');
	let url = tauri::Url::parse(&format!("{base}/code/app/")).ok()?;
	(url.scheme() == "https" && url.host_str().is_some()).then_some(url)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
	tauri::Builder::default()
		.setup(|app| {
			let platform = platform_url(app);
			let url = match &platform {
				Some(url) => WebviewUrl::External(url.clone()),
				None => WebviewUrl::App("index.html".into()),
			};
			let user_agent = format!("{DESKTOP_UA} {APP_UA_TOKEN}");
			let mut window = WebviewWindowBuilder::new(app, "main", url)
				.title(if platform.is_some() { "Clemlab Code" } else { "Clemlab Code Remote" })
				.user_agent(&user_agent);
			// A phone screen is the size: pinning 460x820 there lays the page out wider than the
			// viewport and the right edge of every card is clipped.
			#[cfg(desktop)]
			{
				window = window.inner_size(460.0, 820.0).min_inner_size(380.0, 560.0);
			}
			// Only the platform's page is told the device token; the local mode page never asks for one.
			if platform.is_some() {
				if let Some(script) = apns_script(app) {
					window = window.initialization_script(script);
				}
			}
			window.build()?;
			Ok(())
		})
		.run(tauri::generate_context!())
		.expect("error while running Clemlab Code Remote");
}
