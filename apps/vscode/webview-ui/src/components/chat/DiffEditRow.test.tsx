import { fireEvent, render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

const openFileRelativePath = vi.fn().mockResolvedValue(undefined)
vi.mock("@/services/grpc-client", () => ({
	FileServiceClient: { openFileRelativePath: (request: unknown) => openFileRelativePath(request) },
}))
vi.mock("@shared/proto/cline/common", () => ({
	StringRequest: { create: (x: unknown) => x },
}))

import { DiffEditRow } from "./DiffEditRow"

const patch = ["------- SEARCH", "old line", "=======", "new line", "+++++++ REPLACE"].join("\n")

describe("DiffEditRow", () => {
	it("opens a local task's file in the editor", () => {
		openFileRelativePath.mockClear()
		render(<DiffEditRow patch={patch} path="src/app.ts" />)

		fireEvent.click(screen.getByText("src/app.ts"))

		expect(openFileRelativePath).toHaveBeenCalledWith({ value: "src/app.ts" })
	})
})
