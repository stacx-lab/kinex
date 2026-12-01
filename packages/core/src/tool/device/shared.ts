import type { DeviceReading } from "../../device/reading.ts"
import type { Result } from "../tool.ts"
import { formatJSON } from "../../util/json.ts"

export function noRobot(): Result {
  return {
    title: "no robot configured",
    output: "No robot is configured in this project. Configure the workspace manifest and device profiles first.",
    isError: true,
  }
}

export function unknownDevice(deviceID: string): Result {
  return {
    title: "unknown device",
    output: `no device "${deviceID}" in this workspace`,
    isError: true,
  }
}

export function renderReading(reading: DeviceReading): string {
  return formatJSON({ ...reading.data, ...(reading.filePath ? { file: reading.filePath } : {}) })
}
