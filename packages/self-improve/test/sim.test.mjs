import { test } from 'node:test'
import assert from 'node:assert/strict'
import { verdict } from '../dist/common/sim.js'

test('a verdict is the simulator\'s, and an episode its own error ended says what the error was', () => {
  assert.deepEqual(verdict({ task: 'stack_bowls', seed: 3, step: 40, time_s: 1.6, success: true, reason: 'success' }),
    { success: true, steps: 40, worldS: 1.6, reason: 'success', seed: 3 })
  assert.deepEqual(verdict({ seed: 0, step: 12, time_s: 0.5, success: false, reason: 'failure', cause: 'a block fell off the table' }),
    { success: false, steps: 12, worldS: 0.5, reason: 'failure', cause: 'a block fell off the table', seed: 0 })
  // kinex-sim judge names the error of an episode that ended in one; its first line is the cause.
  const error = "WorkerError: native FileNotFoundError: [Errno 2] No such file or directory: 'ffmpeg'\nTraceback (most recent call last):\n  File ..."
  assert.deepEqual(verdict({ seed: 1, step: 166, time_s: 6.6, success: false, reason: 'error', error }),
    { success: false, steps: 166, worldS: 6.6, reason: 'error', cause: "WorkerError: native FileNotFoundError: [Errno 2] No such file or directory: 'ffmpeg'", seed: 1 })
  assert.equal(verdict({ success: false, reason: 'error' }).cause, undefined, 'an error without words leaves none')
})
