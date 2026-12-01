import type { Def } from "../tool.ts"
import { DeviceTool } from "./device.ts"
import { DeviceStopTool } from "./device_stop.ts"

// The robotics tool family — device-scoped throughout: devices are the unit of
// access and action, and there are no robot-level motion tools. `device` manages
// one device's lifecycle; programs in exec read and command devices; `device_stop`
// is the always-permitted safety stop; setup tools manage provisioning and calibration.
export const DeviceTools: Def[] = [
  DeviceTool,
  DeviceStopTool,
]
