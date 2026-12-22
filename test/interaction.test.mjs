import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Interaction } from '../dist/integration/interaction.js'

test('changing the mode drops the session grants and leaves running calls alone', async () => {
  const interaction = new Interaction('ask')
  let asked = 0
  const ctx = { cwd: '/', hasUI: true, sessionManager: { getSessionId: () => 's' }, ui: { select: async () => { asked++; return 'Allow for this session' } } }
  const ask = () => interaction.host.ask({ permission: 'device_act', description: 'load' })
  await interaction.run(ctx, undefined, async signal => {
    await ask(); await ask()
    assert.equal(asked, 1)
    interaction.setMode('auto'); interaction.setMode('ask')
    assert.equal(signal.aborted, false)
    await ask()
    assert.equal(asked, 2)
  })
  await interaction.run(ctx, undefined, async signal => { interaction.reset(); assert.equal(signal.aborted, true) })
})
