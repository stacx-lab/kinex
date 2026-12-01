import { z } from "zod"
import { define } from "../tool.ts"
import { noRobot, renderReading, unknownDevice } from "./shared.ts"
import { ProfileStore } from "../../device/profile/store.ts"
import { dispatchDevice } from "../../device/dispatch.ts"
import { lifecycleAction } from "../../device/lifecycle.ts"
import { stopDevice } from "../../device/stop.ts"
import DESCRIPTION from "./device.txt"

export const DeviceTool = define("device", {
  description: DESCRIPTION,
  recordingOrigin: "agent",
  parameters: z.strictObject({
    deviceID: z.string().min(1),
    action: z.enum(["load", "unload", "status", "stop"]),
  }),
  execute: async ({ deviceID, action }, ctx) => {
    if (!await ProfileStore.readManifest(ctx.directory)) return noRobot()
    const device = await ProfileStore.readDevice(ctx.directory, deviceID)
    if (!device) return unknownDevice(deviceID)
    await ctx.ask({ permission: action === "status" ? "device_read" : "device_act", description: `${action} on ${device.name}` })
    const reading = action === "load" || action === "unload"
      ? await lifecycleAction(ctx.directory, device, action, ctx.abort)
      : action === "stop"
        ? await stopDevice(ctx.directory, device, ctx.abort)
        : await dispatchDevice(ctx.directory, device, action, {}, undefined, ctx.abort)
    return { title: `${action} on ${deviceID}`, output: renderReading(reading) }
  },
})
