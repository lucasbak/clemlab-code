//! Clemlab Code Remote — the Tauri shell around the shared `remote-ui` web client.
//!
//! Two modes (P2c, ADR-0040):
//!
//! - **local**: the bundled `remote-ui` talks to the extension's bridge on the workstation (pairing, device token),
//!   exactly as before;
//! - **platform**: the window loads the platform's own `/code/app/` — the same bundle, the same session cookie,
//!   the same relay, upload and push hops — so the app holds no credential of its own (the session lives in the
//!   webview's own cookie store) and the platform's page gets no Tauri API (no capability names a remote origin).
//!   `<app config dir>/platform.json`, `{"url": "https://platform.example"}`, selects it.
//!
//! The native half of the app's notifications is `src/apns.m` (ADR-0041): it registers for remote notifications and
//! hands the device token (or the reason there is none) to the callbacks at the bottom of this file, which write
//! `<app config dir>/apns.json` and reload the page.
use std::path::PathBuf;

use tauri::window::Color;
use tauri::{AppHandle, Manager, RunEvent, Theme, WebviewUrl, WebviewWindowBuilder, WindowEvent};

/// The user-agent token the remote UI recognises (P2c, ADR-0040): the machine's audit trail says App, not Safari.
const APP_UA_TOKEN: &str = concat!("ClemlabCodeRemote/", env!("CARGO_PKG_VERSION"));
/// A macOS WKWebView user agent, the browser part of it: the app's token goes after it.
const DESKTOP_UA: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";

/// The APNs topic the platform notifies: the app's own bundle id (ADR-0041). The platform pins the same value, so a
/// device registered for anything else is refused there.
const APNS_TOPIC: &str = "com.clemlab.code.remote";

/// The URL scheme a notification carries: `clemlabcode://machine/<id>` (ADR-0041).
const APNS_SCHEME: &str = "clemlabcode";

/// The remote UI's own `--bg` (remote-ui/src/styles.css) in both themes: the window behind the page is
/// painted with it, so a dark-mode launch does not flash white before the first paint.
fn page_bg(theme: Theme) -> Color {
	match theme {
		Theme::Dark => Color(11, 11, 13, 255),
		_ => Color(255, 255, 255, 255),
	}
}

/// `<app config dir>` — where `platform.json` and `apns.json` live (macOS: `~/Library/Application Support/<id>`).
fn config_dir(app: &AppHandle) -> Option<PathBuf> {
	app.path().app_config_dir().ok()
}

/// One line in `<app config dir>/app.log`: an app launched from Finder has no stderr anyone can read.
fn log_line(app: &AppHandle, line: &str) {
	if let Some(dir) = config_dir(app) {
		use std::io::Write;
		if std::fs::create_dir_all(&dir).is_ok() {
			if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(dir.join("app.log")) {
				let _ = writeln!(file, "{line}");
			}
		}
	}
	eprintln!("{line}");
}

/// The platform this install drives, if any: `<app config dir>/platform.json` holding `{"url": "https://host"}`.
/// A missing or malformed file, or a URL that is not https, leaves the app in local mode.
fn platform_url(app: &AppHandle) -> Option<tauri::Url> {
	let text = std::fs::read_to_string(config_dir(app)?.join("platform.json")).ok()?;
	let value: serde_json::Value = serde_json::from_str(&text).ok()?;
	let base = value.get("url")?.as_str()?.trim().trim_end_matches('/');
	let url = tauri::Url::parse(&format!("{base}/code/app/")).ok()?;
	(url.scheme() == "https" && url.host_str().is_some()).then_some(url)
}

/// The APNs device token APNs gave this install (P2c, ADR-0041), as `<app config dir>/apns.json` — written by the
/// native half once `registerForRemoteNotifications` has answered: `{"token": "<hex>", "environment":
/// "production"|"sandbox"}`, or `{"error": "<reason>"}` when it could not (an unsigned build, a refused
/// permission, APNs itself). It reaches the platform's page as `window.__clemlabApns` through an initialization
/// script: the page sees it before any of its own code runs, and no Tauri IPC is exposed to the platform's origin.
/// No file at all means the page is told nothing and offers no notification controls.
fn apns_script(app: &AppHandle) -> Option<String> {
	let text = std::fs::read_to_string(config_dir(app)?.join("apns.json")).ok()?;
	let value: serde_json::Value = serde_json::from_str(&text).ok()?;
	let token = value.get("token").and_then(|v| v.as_str()).filter(|token| {
		// Only a device token ever reaches the page: the same shape the remote UI accepts (64–200 lowercase hex).
		(64..=200).contains(&token.len()) && token.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
	});
	if let Some(token) = token {
		let environment = match value.get("environment").and_then(|v| v.as_str()) {
			Some("sandbox") => "sandbox",
			_ => "production",
		};
		let device = serde_json::json!({ "token": token, "topic": APNS_TOPIC, "environment": environment });
		return Some(format!("window.__clemlabApns = {device};"));
	}
	// No token: say why, so the page can say it too instead of offering a Web Push a WKWebView does not have.
	let error = value.get("error").and_then(|v| v.as_str())?;
	let device = serde_json::json!({ "token": serde_json::Value::Null, "topic": APNS_TOPIC, "error": error });
	Some(format!("window.__clemlabApns = {device};"))
}

/// Reloads the platform page: the initialization script runs again, now with the token (or the reason there is none).
fn reload(app: &AppHandle) {
	if let Some(window) = app.get_webview_window("main") {
		let _ = window.eval("window.location.reload()");
	}
}

/// `clemlabcode://machine/<id>` — the URL a notification carries — opens that machine on the platform: the page
/// already picks the machine from `?machine_id=` (App.tsx). Local mode has no platform to open it on.
fn open_deep_link(app: &AppHandle, url: &tauri::Url) {
	if url.scheme() != APNS_SCHEME || url.host_str() != Some("machine") {
		return;
	}
	let machine = url.path().trim_matches('/');
	if machine.is_empty() {
		return;
	}
	let Some(platform) = platform_url(app) else {
		return;
	};
	let Ok(target) = tauri::Url::parse(&format!("{platform}?machine_id={machine}")) else {
		return;
	};
	log_line(app, &format!("opening {target}"));
	if let Some(window) = app.get_webview_window("main") {
		let _ = window.navigate(target);
	}
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
	tauri::Builder::default()
		.setup(|app| {
			let handle = app.handle().clone();
			let platform = platform_url(&handle);
			log_line(&handle, &format!("starting: {}", platform.as_ref().map_or_else(|| "local".into(), |url| url.to_string())));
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
				if let Some(script) = apns_script(&handle) {
					window = window.initialization_script(script);
				}
			}
			window.build()?;
			// The app has no chrome of its own: the page is the design, the window only matches its background.
			if let Some(window) = app.get_webview_window("main") {
				let theme = window.theme().unwrap_or(Theme::Light);
				let _ = window.set_background_color(Some(page_bg(theme)));
			}
			// Only platform mode has a platform to notify: local mode never asks for the permission.
			if platform.is_some() {
				#[cfg(any(target_os = "macos", target_os = "ios"))]
				native::start_apns(&handle);
			}
			Ok(())
		})
		.build(tauri::generate_context!())
		.expect("error while building Clemlab Code Remote")
		.run(|app, event| match event {
			// The notification's URL (or any `clemlabcode://` link) arrives here on macOS and iOS.
			RunEvent::Opened { urls } => {
				for url in urls {
					open_deep_link(app, &url);
				}
			}
			// Light/dark switches while the app is open: keep the window behind the page in step.
			RunEvent::WindowEvent {
				event: WindowEvent::ThemeChanged(theme),
				..
			} => {
				if let Some(window) = app.get_webview_window("main") {
					let _ = window.set_background_color(Some(page_bg(theme)));
				}
			}
			_ => {}
		});
}

/// The native half of the app's notifications (P2c, ADR-0041): `src/apns.m` registers for remote notifications and
/// calls these back with the device token, the reason there is none, or the URL of a notification the human tapped.
#[cfg(any(target_os = "macos", target_os = "ios"))]
mod native {
	use super::*;
	use std::ffi::CStr;
	use std::os::raw::c_char;
	use std::sync::OnceLock;

	extern "C" {
		fn clemlab_apns_start();
	}

	/// The app handle the callbacks answer to (set once, before registration starts).
	static APP: OnceLock<AppHandle> = OnceLock::new();

	pub fn start_apns(app: &AppHandle) {
		let _ = APP.set(app.clone());
		unsafe { clemlab_apns_start() };
	}

	/// Writes `<app config dir>/apns.json` and reloads the page so it sees the new state.
	fn record(value: serde_json::Value) {
		let Some(app) = APP.get() else {
			return;
		};
		let Some(dir) = config_dir(app) else {
			return;
		};
		if std::fs::create_dir_all(&dir).is_err() || std::fs::write(dir.join("apns.json"), value.to_string()).is_err() {
			return;
		}
		log_line(app, &format!("apns {value}"));
		reload(app);
	}

	fn text(value: *const c_char) -> Option<String> {
		if value.is_null() {
			return None;
		}
		unsafe { CStr::from_ptr(value) }.to_str().ok().map(str::to_owned)
	}

	/// The device token APNs gave this install, lowercase hex, and the APNs host it belongs to.
	#[no_mangle]
	pub extern "C" fn clemlab_apns_token(hex: *const c_char, environment: *const c_char) {
		let (Some(hex), Some(environment)) = (text(hex), text(environment)) else {
			return;
		};
		record(serde_json::json!({ "token": hex, "environment": environment }));
	}

	/// Why there is no device token (an unsigned build, a refused permission, APNs itself).
	#[no_mangle]
	pub extern "C" fn clemlab_apns_failed(reason: *const c_char) {
		let Some(reason) = text(reason) else {
			return;
		};
		record(serde_json::json!({ "error": reason }));
	}

	/// A notification the human tapped: its payload names the machine to open.
	#[no_mangle]
	pub extern "C" fn clemlab_apns_open_url(url: *const c_char) {
		let Some(url) = text(url) else {
			return;
		};
		if let (Ok(url), Some(app)) = (tauri::Url::parse(&url), APP.get()) {
			open_deep_link(app, &url);
		}
	}
}
