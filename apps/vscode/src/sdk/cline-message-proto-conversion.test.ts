import { ClineMessage } from "@shared/proto/cline/ui"
import { convertClineMessageToProto, convertProtoToClineMessage } from "@shared/proto-conversions/cline-message"
import { describe, expect, it } from "vitest"

/**
 * The transcript fields that exist only so a client can DISPLAY a row correctly
 * — its wall clock and the model's command sentence — must survive the protobuf
 * hop to the webview and the paired remote UI. `ts` is a message identity (a
 * host-boot-seeded counter), so without `createdAt` on the wire every client
 * labelled each row with the host's uptime.
 */
describe("ClineMessage proto conversion: display fields", () => {
	it("carries createdAt and commandDescription out to a client", () => {
		const proto = convertClineMessageToProto({
			ts: 1_700_000_000_123,
			type: "say",
			say: "command",
			text: "npm test",
			createdAt: 1_700_000_050_000,
			commandDescription: "Run the unit tests to check the fix",
		})

		expect(proto.createdAt).toBe(1_700_000_050_000)
		expect(proto.commandDescription).toBe("Run the unit tests to check the fix")
	})

	it("round-trips them back into a domain message", () => {
		const message = convertProtoToClineMessage(
			ClineMessage.create({
				ts: 42,
				createdAt: 1_700_000_050_000,
				commandDescription: "List the files in the repo",
			}),
		)

		expect(message.createdAt).toBe(1_700_000_050_000)
		expect(message.commandDescription).toBe("List the files in the repo")
	})

	it("leaves an unstamped row without a wall clock instead of inventing one", () => {
		const message = convertProtoToClineMessage(ClineMessage.create({ ts: 42 }))

		expect(message.createdAt).toBeUndefined()
		expect(message.commandDescription).toBeUndefined()
	})
})
