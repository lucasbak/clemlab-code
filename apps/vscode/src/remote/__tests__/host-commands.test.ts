import { describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { HostCommands } from "@/shared/WebviewMessage"

/**
 * The chat webview posts `HostCommands.RemotePair` as a `host_command`; the host
 * accepts only ids declared in `HostCommands` and runs them with
 * `vscode.commands.executeCommand`. If the contributed command id ever drifts
 * from the shared constant the chip would be rejected by the whitelist.
 */
describe("HostCommands.RemotePair", () => {
	it("matches the command contributed in package.json", () => {
		const packageJsonPath = path.join(__dirname, "../../../package.json")
		const pkg = JSON.parse(readFileSync(packageJsonPath, "utf8")) as {
			contributes?: { commands?: { command: string }[] }
		}
		const commandIds = (pkg.contributes?.commands ?? []).map((entry) => entry.command)

		expect(commandIds).toContain(HostCommands.RemotePair)
	})
})
