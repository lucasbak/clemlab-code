import { execFileSync } from "node:child_process"
import react from "@vitejs/plugin-react-swc"
import { defineConfig } from "vite"

// Short git sha baked into the bundle so the Environment panel can show which
// UI build a device is running — the fastest way to tell "stale tab" from
// "stale host" when a phone keeps showing an old page after a refresh.
const uiBuild = (() => {
	try {
		return execFileSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim()
	} catch {
		return "dev"
	}
})()

// The built bundle is served by the remote bridge itself (see
// apps/vscode/src/remote/server.ts), so every asset is referenced relatively.
export default defineConfig({
	base: "./",
	define: {
		__UI_BUILD__: JSON.stringify(uiBuild),
	},
	plugins: [react()],
	build: {
		outDir: "dist",
		emptyOutDir: true,
		target: "es2022",
		sourcemap: false,
	},
	server: {
		host: "127.0.0.1",
		port: 25464,
	},
})
