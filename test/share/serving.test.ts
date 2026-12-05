import { strict as assert } from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createShareServer, parseShareArgs } from '../../src/share/server.ts'

test('share server serves the docs shell, config and demo document', async () => {
  let dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-share-test-'))
  let options = parseShareArgs(['--data-dir', dataDir, '--brand', 'Test Docs'])
  let server = createShareServer(options)

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  let address = server.address()
  if (!address || typeof address !== 'object') {
    throw new Error('server did not report a port')
  }
  let base = `http://127.0.0.1:${address.port}`

  try {
    let config = (await (await fetch(`${base}/api/config`)).json()) as {
      mode: string
      brand: string
    }
    assert.equal(config.mode, 'docs')
    assert.equal(config.brand, 'Test Docs')

    let docResponse = await fetch(`${base}/api/docs/demo`)
    assert.equal(docResponse.status, 200)
    let doc = (await docResponse.json()) as {
      id: string
      kind: string
      content: string
    }
    assert.equal(doc.id, 'demo')
    assert.equal(doc.kind, 'markdown')
    assert.match(doc.content, /md-share/)

    let missing = await fetch(`${base}/api/docs/nope`)
    assert.equal(missing.status, 404)

    let page = await fetch(`${base}/d/demo`)
    assert.equal(page.status, 200)
    let html = await page.text()
    assert.match(html, /data-mode="docs"/)
    assert.match(html, /<span class="brand">Test Docs<\/span>/)

    let app = await fetch(`${base}/app.js`)
    assert.equal(app.status, 200)
    assert.match(app.headers.get('content-type') ?? '', /javascript/)
  } finally {
    await new Promise<void>(resolve => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})
