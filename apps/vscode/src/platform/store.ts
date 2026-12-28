import crypto from "node:crypto"

/** The token key in the editor's secret storage; the ADR-0035 sign-in writes it and Disconnect clears it. */
export const TOKEN_SECRET = "clemlab.platform.token"
const MACHINE_ID_KEY = "clemlab.platform.machineId"

/**
 * The narrow secret storage this feature needs; `vscode.SecretStorage` satisfies it.
 * Taking the interface rather than the extension context keeps the store testable
 * and keeps token access in one place.
 */
export interface SecretStorageLike {
	get(key: string): Thenable<string | undefined>
	store(key: string, value: string): Thenable<void>
	delete(key: string): Thenable<void>
}

/** The narrow global state this feature needs; `vscode.Memento` satisfies it. */
export interface GlobalStateLike {
	get<T>(key: string): T | undefined
	update(key: string, value: unknown): Thenable<void>
}

/**
 * What the platform feature keeps between sessions: the personal access token
 * (a secret, never in settings) and this installation's machine id (generated
 * once, so the platform sees one machine across reloads).
 */
export class PlatformStore {
	constructor(
		private readonly secrets: SecretStorageLike,
		private readonly globalState: GlobalStateLike,
	) {}

	async token(): Promise<string | undefined> {
		return this.secrets.get(TOKEN_SECRET)
	}

	async setToken(token: string): Promise<void> {
		await this.secrets.store(TOKEN_SECRET, token)
	}

	async clearToken(): Promise<void> {
		await this.secrets.delete(TOKEN_SECRET)
	}

	machineId(): string {
		let id = this.globalState.get<string>(MACHINE_ID_KEY)
		if (!id) {
			id = crypto.randomUUID()
			void this.globalState.update(MACHINE_ID_KEY, id)
		}
		return id
	}
}
