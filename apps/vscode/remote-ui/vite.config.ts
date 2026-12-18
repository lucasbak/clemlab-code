import react from "@vitejs/plugin-react-swc"
import { defineConfig } from "vite"

// The built bundle is served by the remote bridge itself (see
// apps/vscode/src/remote/server.ts), so every asset is referenced relatively.
export default defineConfig({
	base: "./",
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
