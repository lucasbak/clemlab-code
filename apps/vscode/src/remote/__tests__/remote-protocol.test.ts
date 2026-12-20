import { describe, expect, it } from "bun:test"
import type { SecretStorage } from "vscode"
import { allowedRpcs, isRpcAllowed } from "../allowlist"
import { DeviceStore, PairingManager } from "../auth"
import { parseClientMessage, parsePairRequest } from "../protocol"
import { sanitizeStateFrame } from "../state-frame"

function createFakeSecrets(): { secrets: SecretStorage; raw: Map<string, string> } {
	const raw = new Map<string, string>()
	const secrets = {
		get: async (key: string) => raw.get(key),
		store: async (key: string, value: string) => {
			raw.set(key, value)
		},
		delete: async (key: string) => {
			raw.delete(key)
		},
		onDidChange: () => ({ dispose: () => {} }),
	} as unknown as SecretStorage
	return { secrets, raw }
}

describe("remote allowlist", () => {
	it("allows task/chat/approval RPCs", () => {
		expect(isRpcAllowed("cline.TaskService", "newTask")).toBe(true)
		expect(isRpcAllowed("cline.TaskService", "askResponse")).toBe(true)
		expect(isRpcAllowed("cline.TaskService", "cancelTask")).toBe(true)
		expect(isRpcAllowed("cline.StateService", "subscribeToState")).toBe(true)
		expect(isRpcAllowed("cline.StateService", "getTaskMessages")).toBe(true)
		expect(isRpcAllowed("cline.StateService", "getSubagentRun")).toBe(true)
		expect(isRpcAllowed("cline.UiService", "subscribeToPartialMessage")).toBe(true)
	})

	it("denies settings, auto-approval, reset, MCP and account RPCs", () => {
		expect(isRpcAllowed("cline.StateService", "updateSettings")).toBe(false)
		expect(isRpcAllowed("cline.StateService", "updateSettingsCli")).toBe(false)
		expect(isRpcAllowed("cline.StateService", "updateAutoApprovalSettings")).toBe(false)
		expect(isRpcAllowed("cline.StateService", "resetState")).toBe(false)
		expect(isRpcAllowed("cline.StateService", "trustWorkspace")).toBe(false)
		expect(isRpcAllowed("cline.McpService", "toggleMcpServer")).toBe(false)
		expect(isRpcAllowed("cline.AccountService", "clineAccountLogin")).toBe(false)
	})

	it("denies unknown services and methods (deny by default)", () => {
		expect(isRpcAllowed("cline.UnknownService", "anything")).toBe(false)
		expect(isRpcAllowed("cline.TaskService", "notAMethod")).toBe(false)
		expect(isRpcAllowed("", "")).toBe(false)
		expect(Object.keys(allowedRpcs()).length).toBe(3)
	})
})

describe("state frame sanitizer", () => {
	it("strips an inline transcript and sets the envelope flags", () => {
		const response = {
			request_id: "r1",
			is_streaming: true,
			message: {
				stateJson: JSON.stringify({ epoch: 4, version: "1.0.0", clineMessages: [{ ts: 1 }, { ts: 2 }] }),
			},
		}

		const sanitized = sanitizeStateFrame(response)

		const parsed = JSON.parse(sanitized.message.stateJson)
		expect(parsed.clineMessages).toEqual([])
		expect(parsed.messagesOmitted).toBe(true)
		expect(parsed.messageCount).toBe(2)
		expect(parsed.version).toBe("1.0.0")
		expect(sanitized.message.messagesOmitted).toBe(true)
		expect(sanitized.message.messageCount).toBe(2)
		expect(sanitized.message.messagesEpoch).toBe(4)
		expect(sanitized.request_id).toBe("r1")
		// The input frame is not mutated.
		expect(JSON.parse(response.message.stateJson).clineMessages).toHaveLength(2)
	})

	it("leaves an already-omitted State frame untouched", () => {
		const response = {
			request_id: "r1",
			message: {
				stateJson: JSON.stringify({ clineMessages: [], messagesOmitted: true, messageCount: 5 }),
				messagesOmitted: true,
				messageCount: 5,
				messagesEpoch: 2,
			},
		}
		expect(sanitizeStateFrame(response)).toBe(response)
	})

	it("adds envelope flags when only the JSON marks the transcript omitted", () => {
		const response = {
			request_id: "r1",
			message: { stateJson: JSON.stringify({ clineMessages: [], messagesOmitted: true, messageCount: 9, epoch: 3 }) },
		}

		const sanitized = sanitizeStateFrame(response)

		expect(sanitized.message.messagesOmitted).toBe(true)
		expect(sanitized.message.messageCount).toBe(9)
		expect(sanitized.message.messagesEpoch).toBe(3)
	})

	it("leaves non-State frames untouched", () => {
		const response = { request_id: "r1", message: { value: "task-1" } }
		expect(sanitizeStateFrame(response)).toBe(response)
	})

	it("leaves a malformed stateJson untouched", () => {
		const response = { request_id: "r1", message: { stateJson: "{not json" } }
		expect(sanitizeStateFrame(response)).toBe(response)
	})
})

describe("remote protocol", () => {
	it("parses a valid grpc_request", () => {
		const request = {
			service: "cline.TaskService",
			method: "newTask",
			message: { text: "hi" },
			request_id: "abc",
			is_streaming: false,
		}
		const parsed = parseClientMessage(JSON.stringify({ type: "grpc_request", grpc_request: request }))
		expect(parsed).toEqual({ type: "grpc_request", grpc_request: request })
	})

	it("rejects malformed frames", () => {
		expect(parseClientMessage("not json")).toBeNull()
		expect(parseClientMessage("{}")).toBeNull()
		expect(parseClientMessage(JSON.stringify({ type: "hello" }))).toBeNull()
		expect(
			parseClientMessage(
				JSON.stringify({
					type: "grpc_request",
					grpc_request: { service: "x", method: "y", request_id: "1" },
				}),
			),
		).toBeNull()
		expect(parseClientMessage(JSON.stringify({ type: "grpc_request_cancel", grpc_request_cancel: {} }))).toBeNull()
		expect(parseClientMessage(JSON.stringify({ type: "unknown" }))).toBeNull()
	})

	it("parses ping and cancel", () => {
		expect(parseClientMessage(JSON.stringify({ type: "ping" }))).toEqual({ type: "ping" })
		expect(
			parseClientMessage(JSON.stringify({ type: "grpc_request_cancel", grpc_request_cancel: { request_id: "r1" } })),
		).toEqual({ type: "grpc_request_cancel", grpc_request_cancel: { request_id: "r1" } })
	})

	it("validates pair bodies", () => {
		expect(parsePairRequest({ code: "123456", deviceName: "iPhone" })).toEqual({ code: "123456", deviceName: "iPhone" })
		expect(parsePairRequest({ code: "123456" })).toEqual({ code: "123456", deviceName: undefined })
		expect(parsePairRequest({})).toBeNull()
		expect(parsePairRequest(null)).toBeNull()
		expect(parsePairRequest({ code: 42 })).toBeNull()
	})
})

describe("remote pairing and device tokens", () => {
	it("stores only a hash of the device token and verifies it", async () => {
		const { secrets, raw } = createFakeSecrets()
		const devices = new DeviceStore(secrets)
		const { device, token } = await devices.add("iPhone")
		expect(device.name).toBe("iPhone")
		expect(JSON.stringify(device)).not.toContain(token)
		expect(raw.get("clemlab.remote.devices") ?? "").not.toContain(token)
		expect((await devices.list()).some((d) => d.id === device.id)).toBe(true)
		expect((await devices.verify(token))?.id).toBe(device.id)
		expect(await devices.verify("wrong-token")).toBeUndefined()
	})

	it("revokes a device", async () => {
		const { secrets } = createFakeSecrets()
		const devices = new DeviceStore(secrets)
		const { device, token } = await devices.add("Mac")
		expect(await devices.revoke(device.id)).toBe(true)
		expect(await devices.verify(token)).toBeUndefined()
		expect(await devices.revoke("missing-id")).toBe(false)
	})

	it("issues single-use pairing codes", async () => {
		const { secrets } = createFakeSecrets()
		const devices = new DeviceStore(secrets)
		const pairing = new PairingManager(devices)
		const { code } = pairing.start()
		expect(code).toMatch(/^\d{6}$/)
		const wrong = code === "000000" ? "111111" : "000000"
		expect(await pairing.redeem(wrong, "Attacker")).toBeNull()
		const result = await pairing.redeem(code, "Mac")
		expect(result?.token).toBeTruthy()
		expect(result?.device.name).toBe("Mac")
		expect(await pairing.redeem(code, "Again")).toBeNull()
	})

	it("invalidates the code after repeated wrong guesses", async () => {
		const { secrets } = createFakeSecrets()
		const pairing = new PairingManager(new DeviceStore(secrets))
		const { code } = pairing.start()
		const wrong = code === "000000" ? "111111" : "000000"
		for (let i = 0; i < 5; i++) {
			await pairing.redeem(wrong)
		}
		expect(await pairing.redeem(code)).toBeNull()
	})
})
