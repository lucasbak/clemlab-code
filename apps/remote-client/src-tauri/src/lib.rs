/// Clemlab Code Remote — Tauri shell around the shared `remote-ui` web client.
///
/// The frontend is the same Vite bundle the bridge serves at `https://<host>:8899/`,
/// so pairing, state streaming and RPC all use the identical protocol.
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
	tauri::Builder::default()
		.run(tauri::generate_context!())
		.expect("error while running Clemlab Code Remote")
}
