import assert from 'node:assert/strict'
import { appendFile, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { sessionProgress } from '@kinex/self-improve/common/session-progress'

test('progress follows new complete session messages, skipping inherited history and metadata', async t => {
  const record = await mkdtemp(path.join(tmpdir(), 'kinex-progress-'))
  t.after(() => rm(record, { recursive: true, force: true }))
  const session = path.join(record, 'session.jsonl')
  const row = JSON.stringify({ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'working' }] } })
  await writeFile(session, row + '\n')
  const scan = sessionProgress(record)
  assert.equal(await scan(true), undefined)
  await utimes(session, new Date(), new Date())
  await appendFile(session, '{"type":"model_change"}\n' + row.slice(0, 16))
  assert.equal(await scan(), undefined)
  await appendFile(session, row.slice(16) + '\n')
  assert.equal(await scan(), 'Session recorded a new assistant message')
  await appendFile(session, '{"type":"message","message":{"role":"toolResult"}}\n')
  assert.equal(await scan(), 'Session recorded a new tool result')
  assert.equal(await scan(), undefined)
})
