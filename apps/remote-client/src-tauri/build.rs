fn main() {
	// The native half of the app's notifications (P2c, ADR-0041) is Objective-C: the device
	// token arrives on the application delegate, which Tauri (tao) owns, so a proxy delegate is
	// installed in src/apns.m. macOS and iOS only.
	let target_os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
	if target_os == "macos" || target_os == "ios" {
		println!("cargo:rerun-if-changed=src/apns.m");
		cc::Build::new().file("src/apns.m").flag("-fobjc-arc").compile("clemlab_apns");
		let frameworks: &[&str] = if target_os == "ios" {
			&["UIKit", "Foundation", "UserNotifications"]
		} else {
			&["AppKit", "Foundation", "UserNotifications", "Security"]
		};
		for framework in frameworks {
			println!("cargo:rustc-link-lib=framework={framework}");
		}
	}
	tauri_build::build()
}
