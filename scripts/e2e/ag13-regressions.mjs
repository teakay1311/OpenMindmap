/* Run against an isolated production server. Uses an existing Playwright installation. */
import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
const { chromium } = await import(process.env.OMM_PLAYWRIGHT_MODULE ? pathToFileURL(path.join(process.env.OMM_PLAYWRIGHT_MODULE, 'index.mjs')).href : 'playwright')
const fixture = JSON.parse(fs.readFileSync(new URL('../../tests/fixtures/verified-projects.json', import.meta.url)))
const origin = process.env.OMM_TEST_URL || 'http://127.0.0.1:4495'
const evidence = process.env.OMM_TEST_EVIDENCE || '/private/tmp/omm-ag13-browser'
fs.mkdirSync(evidence, { recursive: true })
const results = [], runtimeErrors = []
const browser = await chromium.launch({ executablePath: process.env.OMM_CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true })
const context = await browser.newContext({ viewport: { width: 900, height: 800 }, acceptDownloads: true })
await context.addInitScript(() => { window.__OMM_NATIVE_MACOS__ = { testHarness: true } })
const page = await context.newPage()
page.setDefaultTimeout(8000)
page.on('pageerror', e => runtimeErrors.push(e.message))
const state = () => page.evaluate(() => {
  const s = window.__ommUseApp.getState()
  return { doc: s.doc, editor: s.editor, history: s.past.length, status: s.saveStatus, selection: s.selection, layoutPickerOpen: s.layoutPickerOpen }
})
async function seed(patch = {}) {
  await page.goto(origin)
  await page.evaluate(({ f, patch }) => {
    localStorage.clear()
    const doc = { ...f.a, layout: { ...f.a.layout, kind: 'logic', direction: 'right' }, ...patch }
    localStorage.setItem('omm.project.' + doc.project_id, JSON.stringify(doc))
    localStorage.setItem('omm.registry.v3', JSON.stringify(f.registry.filter(m => m.id === doc.project_id)))
    localStorage.setItem('omm.settings.v3', JSON.stringify({ ...f.settings, lastProjectId: doc.project_id, autosaveEnabled: false }))
    localStorage.setItem('omm.cleanShutdown', '1')
  }, { f: fixture, patch })
  await page.reload()
  await page.waitForFunction(() => window.__ommUseApp?.getState().hydrated && window.__ommIO)
  await page.evaluate(() => window.__ommUseApp.setState({ sidebar: 'hidden', inspectorOpen: false, camera: { x: 260, y: 0, zoom: .7 } }))
  await page.locator('svg text').filter({ hasText: /^Alpha$/ }).first().waitFor()
}
async function select(text) { await page.locator('svg text').filter({ hasText: new RegExp('^' + text + '$') }).first().click() }
async function inspector(tab) {
  await page.getByRole('button', { name: 'Kiểu', exact: true }).click()
  await page.getByRole('button', { name: tab, exact: true }).click()
}
async function check(name, fn) {
  if (process.env.OMM_CASE && !name.startsWith(process.env.OMM_CASE)) return
  if (process.env.OMM_TEST_SCOPE === 'p2' && !name.startsWith('P2-')) return
  if (process.env.OMM_TEST_SCOPE === 'ag12' && !name.startsWith('AG12-')) return
  if (process.env.OMM_TEST_SCOPE === 'ime-p1' && name !== '01b-ime-journal-and-recovery') return
  try { await fn(); results.push({ name, status: 'PASS' }); console.log('PASS', name) }
  catch (e) { results.push({ name, status: 'FAIL', error: e.stack }); console.log('FAIL', name, e.message) }
  await page.screenshot({ path: path.join(evidence, name + '.png') })
  fs.writeFileSync(path.join(evidence, 'results.json'), JSON.stringify({ results, runtimeErrors }, null, 2))
}
function node(text) { return page.locator('[data-omm-canvas] svg text').filter({ hasText: new RegExp('^' + text + '$') }).first() }
async function box(text) { const b = await node(text).boundingBox(); assert.ok(b); return { x: b.x + b.width / 2, y: b.y + b.height / 2 } }
try {
  await check('P2-selection-click-and-cancel', async () => {
    const rootText = fixture.a.topics.find(t => t.id === fixture.a.central_topic_id).text
    async function group(first = rootText, second = 'Alpha') {
      await seed(); await select(first); await page.keyboard.down('Shift'); await select(second); await page.keyboard.up('Shift')
      return { before: await state(), point: await box(second) }
    }
    const proof = []
    for (const [first, second, id] of [[rootText, 'Alpha', 'branch-a'], ['Beta', 'Lá nhỏ', 'leaf-a']]) {
      const { before } = await group(first, second); await select(second); const after = await state()
      proof.push({ case: second, before: before.selection, after: after.selection })
      assert.deepEqual(after.selection, [id]); assert.deepEqual(after.doc, before.doc); assert.equal(after.history, before.history); assert.equal(after.status, before.status)
    }
    for (const mode of ['drag-return', 'escape', 'pointercancel', 'lostcapture', 'blur', 'document', 'generation', 'tool']) {
      const { before, point } = await group()
      await page.evaluate(() => document.addEventListener('pointerdown', e => { window.__p2Pointer = { id: e.pointerId, target: e.target } }, { once: true, capture: true }))
      await page.mouse.move(point.x, point.y); await page.mouse.down()
      if (mode === 'drag-return') {
        await page.mouse.move(point.x + 35, point.y + 20, { steps: 5 }); await page.mouse.move(point.x, point.y, { steps: 5 })
      } else if (mode === 'escape') await page.keyboard.press('Escape')
      else if (mode === 'pointercancel' || mode === 'lostcapture') {
        await page.evaluate(mode => {
          const p = window.__p2Pointer
          p.target.dispatchEvent(new PointerEvent(mode === 'pointercancel' ? 'pointercancel' : 'lostpointercapture', { bubbles: true, pointerId: p.id }))
        }, mode)
      } else if (mode === 'blur') await page.evaluate(() => window.dispatchEvent(new Event('blur')))
      else if (mode === 'document') await page.evaluate(() => window.__ommUseApp.setState(s => ({ doc: structuredClone(s.doc) })))
      else if (mode === 'generation') await page.evaluate(() => window.__ommUseApp.setState(s => ({ generation: s.generation + 1 })))
      else await page.evaluate(() => window.__ommUseApp.getState().setTool('pen'))
      await page.evaluate(() => new Promise(requestAnimationFrame)); await page.mouse.up()
      const after = await state(); proof.push({ mode, selection: after.selection })
      assert.deepEqual(after.selection, before.selection); assert.deepEqual(after.doc, before.doc); assert.equal(after.history, before.history); assert.equal(after.status, before.status)
      if (mode === 'tool') await page.evaluate(() => window.__ommUseApp.getState().setTool('select'))
      await select('Beta'); assert.deepEqual((await state()).selection, ['branch-b']) // no stuck gesture
    }
    const { before, point } = await group()
    await page.mouse.move(point.x, point.y); await page.mouse.down(); await page.mouse.move(point.x + 2, point.y + 1); await page.mouse.up()
    assert.deepEqual((await state()).selection, ['branch-a']); assert.deepEqual((await state()).doc, before.doc)
    fs.writeFileSync(path.join(evidence, 'p2-selection-proof.json'), JSON.stringify(proof, null, 2))
  })
  await check('P2-selection-compatible-freeform-drag', async () => {
    await seed({ layout: { ...fixture.a.layout, kind: 'freeform', direction: 'both' } })
    await select('Alpha'); await page.keyboard.down('Shift'); await select('Beta'); await page.keyboard.up('Shift')
    const before = await state(), point = await box('Alpha')
    await page.mouse.move(point.x, point.y); await page.mouse.down(); assert.deepEqual((await state()).selection, before.selection)
    await page.mouse.move(point.x + 70, point.y + 40, { steps: 8 }); await page.mouse.up()
    const changed = await state(); assert.deepEqual(changed.selection, before.selection); assert.equal(changed.history, before.history + 1)
    await page.keyboard.press('Control+z'); assert.deepEqual((await state()).doc.topics, before.doc.topics)
    await page.keyboard.press('Control+Shift+z'); assert.deepEqual((await state()).doc.topics, changed.doc.topics)
  })
  await check('P2-selection-compatible-auto-drag', async () => {
    const target = { ...structuredClone(fixture.a.topics.find(t => t.id === 'branch-b')), id: 'drop-target', text: 'Drop target', order: 2 }
    await seed({ topics: [...fixture.a.topics, target] })
    await select('Alpha'); await page.keyboard.down('Shift'); await select('Beta'); await page.keyboard.up('Shift')
    const before = await state(), from = await box('Alpha'), to = await box('Drop target')
    await page.mouse.move(from.x, from.y); await page.mouse.down(); assert.deepEqual((await state()).selection, before.selection)
    await page.mouse.move(to.x, to.y, { steps: 12 }); await page.mouse.up()
    const changed = await state(); assert.deepEqual(changed.selection, before.selection); assert.equal(changed.history, before.history + 1)
    for (const id of ['branch-a', 'branch-b']) assert.equal(changed.doc.topics.find(t => t.id === id).parent_id, 'drop-target')
    assert.equal(changed.doc.topics.find(t => t.id === 'leaf-a').parent_id, 'branch-a')
    for (const key of ['crosslinks', 'assets', 'drawings']) assert.deepEqual(changed.doc[key], before.doc[key])
    await page.keyboard.press('Control+z'); assert.deepEqual((await state()).doc.topics, before.doc.topics)
    await page.keyboard.press('Control+Shift+z'); assert.deepEqual((await state()).doc.topics, changed.doc.topics)
    fs.writeFileSync(path.join(evidence, 'p2-auto-drag-proof.json'), JSON.stringify({ before, changed }, null, 2))
  })
  await check('P2-fixed-url-linked-smoke', async () => {
    await seed()
    // Prepare a stored legacy URL with a Fixed frame that exactly fits its current content.
    await page.evaluate(() => {
      const s = window.__ommUseApp.getState(), doc = structuredClone(s.doc), n = doc.topics.find(t => t.id === 'branch-a')
      n.text = 'X'; n.notes = null; n.checkbox = null; n.url = 'javascript:alert(1)'; n.style.box_style = { shape: 'rect', size_mode: 'fixed', width_world: 120, height_world: 32 }
      doc.assets.push({ id: 'p2-image', mime: 'image/png', width: 1, height: 1, hash: 'p2-image', data_url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==' })
      doc.topics.find(t => t.id === 'branch-b').image = { asset_id: 'p2-image', fit: 'contain', placement: 'above', width_fraction: .5 }
      doc.drawings.push({ id: 'p2-drawing', kind: 'pen', points: [{ x: 0, y: 0 }, { x: 20, y: 30 }], color: '#123456', width_world: 2, opacity: .5, layer_order: 0 })
      window.__ommUseApp.setState({ doc, camera: { x: 260, y: 0, zoom: .7 } })
    })
    await node('X').waitFor()
    const height = await node('X').evaluate(el => el.closest('g').querySelector('path').getBBox().height)
    await page.evaluate(height => {
      const s = window.__ommUseApp.getState(), doc = structuredClone(s.doc)
      doc.topics.find(t => t.id === 'branch-a').style.box_style.height_world = Math.ceil(height)
      const raw = JSON.stringify(doc); localStorage.setItem('omm.project.' + doc.project_id, raw)
      window.__ommUseApp.setState({ doc, persistedRaw: raw, saveStatus: 'clean', past: [], future: [] })
    }, height)
    await select('X'); await page.keyboard.down('Shift'); await select('Beta'); await page.keyboard.up('Shift')
    const source = await state(); await page.keyboard.press('Control+c')
    await select(fixture.a.topics.find(t => t.id === fixture.a.central_topic_id).text); await page.keyboard.press('Control+v')
    const pasted = await state(); assert.equal(pasted.doc.topics.length, source.doc.topics.length + 3); assert.equal(pasted.doc.crosslinks.length, source.doc.crosslinks.length * 2)
    await page.keyboard.press('Control+z'); assert.deepEqual((await state()).doc.topics, source.doc.topics)
    await page.evaluate(() => window.__ommUseApp.getState().setSelection(['branch-a']))
    await inspector('Nội dung'); const before = await state()
    const url = page.getByPlaceholder('https://…'); await url.fill('https://example.com'); await url.press('Enter')
    const changed = await state(), target = changed.doc.topics.find(t => t.id === 'branch-a')
    const measured = await node('X').evaluate(el => el.closest('g').querySelector('path').getBBox().height)
    assert.equal(target.style.box_style.height_world, measured); assert.ok(measured > Math.ceil(height))
    assert.equal(changed.history, before.history + 1); assert.equal(changed.doc.document_revision, before.doc.document_revision + 1)
    assert.deepEqual({ ...changed.doc, updated_at: before.doc.updated_at, document_revision: before.doc.document_revision,
      topics: changed.doc.topics.map(t => t.id === 'branch-a' ? { ...t, url: before.doc.topics.find(old => old.id === t.id).url, style: before.doc.topics.find(old => old.id === t.id).style } : t) }, before.doc)
    await page.locator('[data-omm-canvas]').focus(); await page.keyboard.press('Control+z')
    assert.deepEqual((await state()).doc.topics, before.doc.topics)
    await page.keyboard.press('Control+Shift+z'); assert.deepEqual((await state()).doc.topics, changed.doc.topics)
    await page.keyboard.press('Control+s'); await page.waitForFunction(() => window.__ommUseApp.getState().saveStatus === 'clean')
    const saved = JSON.parse(JSON.stringify((await state()).doc)); const raw = await page.evaluate(id => localStorage.getItem('omm.project.' + id), saved.project_id)
    assert.deepEqual(JSON.parse(raw), saved)
    await page.reload(); await page.waitForFunction(() => window.__ommUseApp?.getState().doc && window.__ommIO)
    assert.deepEqual((await state()).doc, saved); assert.equal((await state()).history, 0)
    await page.keyboard.press('Control+e'); const dialog = page.getByRole('dialog', { name: 'Xuất tệp', exact: true }); await dialog.waitFor()
    await dialog.locator('select').first().selectOption('json')
    const download = page.waitForEvent('download'); await dialog.getByRole('button', { name: 'Xuất file', exact: true }).click()
    const exported = path.join(evidence, 'p2-linked-export.json'); await (await download).saveAs(exported)
    const json = JSON.parse(fs.readFileSync(exported)); for (const key of ['topics', 'assets', 'crosslinks', 'drawings', 'layout', 'theme_id', 'map_style_overrides']) assert.deepEqual(json[key], saved[key])
    fs.writeFileSync(path.join(evidence, 'p2-fixed-proof.json'), JSON.stringify({ beforeHeight: Math.ceil(height), afterHeight: measured, saved, historyAfterReload: 0 }, null, 2))
  })
  await check('AG12-B01-S', async () => {
    await seed(); await node('Alpha').click(); await inspector('Hình khối')
    const color = page.getByRole('button', { name: 'Chọn màu nền', exact: true })
    await color.click(); await page.getByRole('button', { name: 'Trong suốt', exact: true }).click()
    await color.click(); await page.getByRole('button', { name: 'Màu #2563EB', exact: true }).click()
    const s = await state(); const fill = s.doc.topics.find(t => t.id === 'branch-a').style.box_style.fill
    fs.writeFileSync(path.join(evidence, 'color-proof.json'), JSON.stringify({ fill, doc: s.doc }, null, 2))
    assert.equal(fill.toUpperCase(), '#2563EB'); return { fill }
  })
  await check('AG12-B02-Q', async () => {
    await seed(); await node('Beta').click(); await page.keyboard.press('Control+f')
    await page.getByRole('textbox', { name: 'Tìm trong tiêu đề và ghi chú' }).fill('Alpha')
    await page.waitForFunction(() => window.__ommUseApp.getState().search.query === 'Alpha')
    const s = await state(); fs.writeFileSync(path.join(evidence, 'search-proof.json'), JSON.stringify(s, null, 2))
    assert.deepEqual(s.selection, ['branch-a']); return s.search
  })
  await check('AG12-B04-D', async () => {
    await seed({ layout: { ...fixture.a.layout, kind: 'freeform', direction: 'both' } }); await node('Alpha').click(); await page.keyboard.down('Shift'); await node('Beta').click(); await page.keyboard.up('Shift')
    const before = await state(); const p = await box('Alpha'); await page.mouse.move(p.x, p.y); await page.mouse.down(); const down = await state()
    await page.mouse.move(p.x + 65, p.y + 35, { steps: 8 }); await page.mouse.up(); const after = await state()
    fs.writeFileSync(path.join(evidence, 'drag-proof.json'), JSON.stringify({ before, down, after }, null, 2))
    assert.deepEqual(down.selection, before.selection); assert.deepEqual(after.selection, before.selection); assert.equal(after.history, before.history + 1)
    return { selected: after.selection }
  })
  await check('AG12-B05-K-delete', async () => {
    await seed(); await node('Alpha').click(); await page.evaluate(() => window.__ommUseApp.setState({ sidebar: 'open' }))
    const row = page.locator('[data-project-transition][tabindex="0"]').first(); await row.focus(); const before = await state(); await page.keyboard.press('Delete'); const after = await state()
    fs.writeFileSync(path.join(evidence, 'sidebar-delete-proof.json'), JSON.stringify({ before, after }, null, 2))
    assert.deepEqual(after.doc, before.doc); assert.equal(after.history, before.history); return { topics: after.doc.topics.length }
  })
  await check('AG12-B05-K-enter', async () => {
    await seed(); await node('Alpha').click(); await page.evaluate(() => window.__ommUseApp.setState({ sidebar: 'open' }))
    await page.locator('[data-project-transition][tabindex="0"]').first().focus(); const before = await state(); await page.keyboard.press('Enter')
    await page.waitForFunction(() => !window.__ommUseApp.getState().transitionBusy); const after = await state()
    assert.deepEqual(after.doc.topics, before.doc.topics); return { before: before.doc.topics.length, after: after.doc.topics.length }
  })
  await check('AG12-B06-P', async () => {
    await seed(); await page.evaluate(() => window.__ommUseApp.setState({ drawMode: true, tool: 'pen' }))
    const cb = page.locator('[data-omm-canvas] g[data-omm-control]').filter({ has: page.locator(':scope > rect[rx="3.5"]') }).first()
    const p = await cb.boundingBox(); assert.ok(p); const before = await state()
    await page.mouse.move(p.x + p.width / 2, p.y + p.height / 2); await page.mouse.down(); await page.mouse.move(p.x + p.width / 2 + 40, p.y + p.height / 2 + 20, { steps: 5 }); await page.mouse.up()
    const after = await state(); fs.writeFileSync(path.join(evidence, 'drawing-proof.json'), JSON.stringify({ before, after }, null, 2))
    assert.equal(after.doc.topics.find(t => t.id === 'branch-a').checkbox, before.doc.topics.find(t => t.id === 'branch-a').checkbox)
    assert.equal(after.doc.drawings.length, before.doc.drawings.length + 1); return { drawings: after.doc.drawings.length }
  })
  await check('AG12-B07-N', async () => {
    await seed(); await page.evaluate(() => window.__ommUseApp.getState().setImportOpen(true))
    const dialog = page.getByRole('dialog', { name: 'Nhập dự án', exact: true })
    await dialog.locator('input[type=file]').setInputFiles({ name: 'Named.md', mimeType: 'text/markdown', buffer: Buffer.from('# Imported\n\n- Child') })
    await dialog.getByRole('textbox', { name: 'Tên dự án' }).fill('     ')
    const source = (await state()).doc.project_id; await dialog.getByRole('button', { name: 'Tạo dự án', exact: true }).click()
    await page.waitForFunction(id => window.__ommUseApp.getState().doc.project_id !== id, source)
    const s = await state(); assert.ok(s.doc.name.trim().length); return { name: s.doc.name }
  })
  await check('AG12-B08-C', async () => {
    await seed({ drawings: [{ id: 'qa-draw', kind: 'pen', points: [{ x: 0, y: 0 }, { x: 40, y: 40 }], color: '#EF4444', width_world: 2, opacity: 1, layer_order: 0 }] })
    await page.evaluate(() => window.__ommUseApp.setState({ selection: ['drawing:qa-draw'], inspectorOpen: true }))
    await page.getByRole('button', { name: 'Chọn màu', exact: true }).click()
    assert.equal(await page.getByRole('button', { name: 'Xóa override (kế thừa)', exact: true }).count(), 0)
    return { clearAction: false }
  })
  await check('AG12-linked-color-search-drag-controls', async () => {
    await seed(); await select('Alpha'); await inspector('Hình khối')
    const color = page.getByRole('button', { name: 'Chọn màu nền', exact: true })
    await color.click(); await page.getByRole('button', { name: 'Trong suốt', exact: true }).click()
    await color.click()
    await page.getByRole('textbox', { name: 'Mã màu hex' }).fill('#12345600')
    await page.getByRole('button', { name: 'Áp dụng', exact: true }).click()
    assert.equal((await state()).doc.topics.find(t => t.id === 'branch-a').style.box_style.fill, '#12345600')
    await color.click(); await page.getByRole('slider', { name: 'Độ mờ màu (%)' }).fill('50')
    await page.getByRole('button', { name: 'Màu #2563EB', exact: true }).click()
    assert.equal((await state()).doc.topics.find(t => t.id === 'branch-a').style.box_style.fill.toLowerCase(), '#2563eb80')
    await color.click(); assert.equal(await page.getByRole('button', { name: 'Xóa override (kế thừa)', exact: true }).count(), 1)
    await page.getByRole('button', { name: 'Xóa override (kế thừa)', exact: true }).click()
    assert.equal((await state()).doc.topics.find(t => t.id === 'branch-a').style.box_style?.fill, null)

    const topics = structuredClone(fixture.a.topics); topics.find(t => t.id === 'branch-a').collapsed = true
    await seed({ topics }); const before = await state()
    await page.evaluate(() => { const s = window.__ommUseApp.getState(); s.focusBranch('branch-b'); s.setCamera({ x: 123, y: 45, zoom: .8 }) })
    await page.keyboard.press('Control+f'); await page.getByRole('textbox', { name: 'Tìm trong tiêu đề và ghi chú' }).fill('Lá nhỏ')
    await node('Lá nhỏ').waitFor(); assert.deepEqual((await state()).selection, ['leaf-a'])
    await page.getByRole('button', { name: 'Đóng tìm kiếm', exact: true }).click()
    await page.waitForFunction(() => window.__ommUseApp.getState().camera.x === 123)
    assert.deepEqual((await state()).doc, before.doc); assert.equal((await state()).history, before.history)
    assert.equal(await node('Lá nhỏ').count(), 0)

    await seed({ layout: { ...fixture.a.layout, kind: 'freeform', direction: 'both' } })
    await select('Alpha'); await page.keyboard.down('Shift'); await select('Beta'); await page.keyboard.up('Shift')
    const group = await state(), start = await box('Alpha')
    await page.mouse.move(start.x, start.y); await page.mouse.down(); await page.mouse.move(start.x + 70, start.y + 40, { steps: 8 }); await page.mouse.up()
    const moved = await state(); assert.equal(moved.history, group.history + 1)
    const positions = moved.doc.topics.filter(t => ['branch-a','branch-b'].includes(t.id)).map(t => t.manual_position)
    assert.ok(positions.every(Boolean))
    await page.keyboard.press('Control+z'); assert.deepEqual((await state()).doc.topics, group.doc.topics)
    await page.keyboard.press('Control+Shift+z'); assert.deepEqual((await state()).doc.topics, moved.doc.topics)
    await page.keyboard.down('Shift'); await select('Alpha'); await page.keyboard.up('Shift')
    assert.deepEqual((await state()).selection, ['branch-b'])
    const history = (await state()).history; await select('Beta'); assert.equal((await state()).history, history)

    await seed(); const checkbox = page.locator('[data-omm-canvas] g[data-omm-control]').filter({ has: page.locator(':scope > rect[rx="3.5"]') }).first()
    await page.evaluate(() => window.__ommUseApp.setState({ drawMode: true, tool: 'select' }))
    await checkbox.click(); assert.equal((await state()).doc.topics.find(t => t.id === 'branch-a').checkbox, true)
    await page.keyboard.press('Control+z'); assert.equal((await state()).doc.topics.find(t => t.id === 'branch-a').checkbox, false)
  })
  await check('AG12-name-formats-and-version', async () => {
    const imported = structuredClone(fixture.b)
    imported.name = '  Native Name  '
    const files = [
      ['Space.txt', 'text/plain', 'Root\n  Child'],
      ['Space.opml', 'text/xml', '<?xml version="1.0"?><opml version="2.0"><body><outline text="Root"><outline text="Child"/></outline></body></opml>'],
      ['Space.json', 'application/json', JSON.stringify(imported)],
      ['Native.json', 'application/json', JSON.stringify(imported), 'open'],
    ]
    for (const [name, mimeType, text, mode] of files) {
      await seed(); await page.evaluate(() => window.__ommUseApp.getState().setImportOpen(true))
      const dialog = page.getByRole('dialog', { name: 'Nhập dự án', exact: true })
      await dialog.locator('input[type=file]').setInputFiles({ name, mimeType, buffer: Buffer.from(text) })
      if (mode === 'open') await dialog.getByRole('radio', { name: 'Mở (giữ project_id)', exact: true }).check()
      await dialog.getByRole('textbox', { name: 'Tên dự án' }).fill('    ')
      const id = (await state()).doc.project_id
      await dialog.getByRole('button', { name: mode === 'open' ? 'Mở dự án' : 'Tạo dự án', exact: true }).click()
      await page.waitForFunction(id => window.__ommUseApp.getState().doc.project_id !== id, id)
      const doc = (await state()).doc; assert.ok(doc.name.trim()); assert.equal(doc.name, doc.name.trim())
    }
    await page.keyboard.press('Escape')
    await page.getByTitle('Mở menu ứng dụng (Alt+F10)', { exact: true }).click()
    await page.locator('[data-menu-id="A42"]').click()
    const about = page.getByRole('dialog', { name: 'Giới thiệu', exact: true }); await about.waitFor()
    const version = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url))).version
    assert.ok((await about.innerText()).includes('Phiên bản ' + version))
    await page.keyboard.press('Escape')
    await page.getByTitle('Mở menu ứng dụng (Alt+F10)', { exact: true }).click()
    const diagnostic = page.waitForEvent('download'); await page.locator('[data-menu-id="A43"]').click()
    const logFile = path.join(evidence, 'diagnostic.json'); await (await diagnostic).saveAs(logFile)
    assert.equal(JSON.parse(fs.readFileSync(logFile)).version, version)
    const result = await page.evaluate(async () => {
      window.__ommUseApp.getState().toast('info', 'Version verification')
      const response = await fetch('/api'); return { status: response.status, payload: await response.json() }
    })
    assert.equal(result.status, 200); assert.deepEqual(result.payload, { message: 'Hello, world!' })
  })
  await check('AG12-smoke-create-copy-save-reopen-export', async () => {
    await seed(); await select('Alpha'); await page.keyboard.press('Tab')
    const editor = page.getByRole('textbox', { name: 'Sửa tiêu đề node', exact: true }); await editor.waitFor()
    const selection = await editor.evaluate(el => ({ start: el.selectionStart, end: el.selectionEnd, length: el.value.length }))
    assert.equal(selection.start, 0); assert.equal(selection.end, selection.length)
    await page.keyboard.type('New child'); await page.keyboard.press('Enter')
    assert.equal((await state()).doc.topics.some(t => t.text === 'New child'), true)
    await select('Alpha'); await page.keyboard.down('Shift'); await select('Beta'); await page.keyboard.up('Shift')
    const before = await state(); await page.keyboard.press('Control+c')
    await select(fixture.a.topics.find(t => t.id === fixture.a.central_topic_id).text)
    await page.keyboard.press('Control+v')
    const after = await state(); assert.equal(after.doc.topics.length, before.doc.topics.length + 4)
    assert.equal(after.doc.crosslinks.length, before.doc.crosslinks.length * 2)
    await page.keyboard.press('Control+s'); await page.waitForFunction(() => window.__ommUseApp.getState().saveStatus === 'clean')
    const saved = JSON.parse(JSON.stringify((await state()).doc)); await page.reload(); await node('Alpha').first().waitFor()
    assert.deepEqual((await state()).doc, saved)
    await page.keyboard.press('Control+e')
    const dialog = page.getByRole('dialog', { name: 'Xuất tệp', exact: true }); await dialog.waitFor()
    await dialog.locator('select').first().selectOption('json')
    const download = page.waitForEvent('download'); await dialog.getByRole('button', { name: 'Xuất file', exact: true }).click()
    const file = await download; const target = path.join(evidence, 'linked-smoke.json'); await file.saveAs(target)
    assert.deepEqual(JSON.parse(fs.readFileSync(target)).topics, saved.topics)
  })
  await check('01-manual-save-title-and-notes', async () => {
    await seed(); await select('Alpha'); await page.keyboard.press('F2')
    const title = page.getByRole('textbox', { name: 'Sửa tiêu đề node', exact: true })
    await title.fill('Manual saved title')
    assert.match(await page.getByTitle('Trạng thái lưu dự án', { exact: true }).innerText(), /Chưa lưu/)
    await page.keyboard.press('Control+s')
    await page.waitForFunction(() => !window.__ommUseApp.getState().editor && window.__ommUseApp.getState().saveStatus === 'clean')
    let s = await state(); assert.equal(s.doc.topics.find(t => t.id === 'branch-a').text, 'Manual saved title')
    await inspector('Nội dung')
    await page.getByRole('textbox', { name: 'Xem trước ghi chú' }).focus()
    const note = page.getByRole('textbox', { name: 'Nội dung ghi chú Markdown' })
    await note.fill('Notes from keyboard save'); await page.keyboard.press('Control+s')
    await page.waitForFunction(() => !window.__ommUseApp.getState().editor && window.__ommUseApp.getState().saveStatus === 'clean')
    s = await state(); assert.equal(s.doc.topics.find(t => t.id === 'branch-a').notes, 'Notes from keyboard save')
    const disk = await page.evaluate(id => JSON.parse(localStorage.getItem('omm.project.' + id)), s.doc.project_id)
    assert.deepEqual(disk, s.doc)
  })
  await check('01b-ime-journal-and-recovery', async () => {
    const text = '**Ghi chú IME mới**\n\n  Giữ thụt lề 😀'
    const proofs = []
    for (const asCopy of [false, true]) {
      await seed(); await select('Alpha'); await inspector('Nội dung')
      const source = (await state()).doc
      const rawSource = await page.evaluate(id => localStorage.getItem('omm.project.' + id), source.project_id)
      await page.getByRole('textbox', { name: 'Xem trước ghi chú' }).focus()
      const note = page.getByRole('textbox', { name: 'Nội dung ghi chú Markdown' })
      const journalReady = expected => page.waitForFunction(({ id, text }) => Object.keys(localStorage).some(key => {
        try { const j = JSON.parse(localStorage.getItem(key)); return j?.journal_schema_version === 1 && j.project_id === id && j.node_id === 'branch-a' && j.field === 'notes' && j.draft_text === text } catch { return false }
      }), { id: source.project_id, text: expected })
      await note.fill('Old note'); await journalReady('Old note')
      await note.dispatchEvent('compositionstart', { data: '' })
      await note.fill(text)
      await note.dispatchEvent('compositionend', { data: 'mới' })
      await journalReady(text) // no extra input, blur, commit or save
      const pending = await state()
      assert.equal(pending.editor.draft, text); assert.equal(pending.editor.composing, false)
      assert.deepEqual(pending.doc, source)
      await page.screenshot({ path: path.join(evidence, `ime-before-reload-${asCopy}.png`) })
      page.once('dialog', d => d.accept())
      await page.reload()
      await page.waitForFunction(id => window.__ommUseApp?.getState().doc?.project_id === id, source.project_id)
      const dialog = page.getByRole('dialog', { name: 'Khôi phục dữ liệu', exact: true })
      await dialog.waitFor()
      const candidate = await page.evaluate(() => window.__ommUseApp.getState().recovery.candidates.find(c => c.draft?.field === 'notes'))
      assert.equal(candidate.draft.draft_text, text)
      await dialog.getByRole('button', { name: asCopy ? 'Khôi phục thành bản sao' : 'Khôi phục vào dự án', exact: true }).click()
      await dialog.waitFor({ state: 'hidden' })
      const recovered = (await state()).doc
      assert.equal(recovered.topics.find(t => t.id === 'branch-a').notes, text)
      assert.deepEqual(recovered.crosslinks, source.crosslinks); assert.deepEqual(recovered.assets, source.assets)
      assert.deepEqual(recovered.topics.map(t => ({ ...t, notes: t.id === 'branch-a' ? source.topics.find(n => n.id === t.id).notes : t.notes })), source.topics)
      if (asCopy) {
        assert.notEqual(recovered.project_id, source.project_id)
        assert.equal(await page.evaluate(id => localStorage.getItem('omm.project.' + id), source.project_id), rawSource)
      } else assert.equal(recovered.project_id, source.project_id)
      proofs.push({ asCopy, candidate, recovered, source })
    }
    fs.writeFileSync(path.join(evidence, 'ime-recovery-proof.json'), JSON.stringify(proofs, null, 2))
    const revertedProofs = []
    for (const route of ['normal', 'leave-cancel']) {
      await seed(); await select('Alpha'); await inspector('Nội dung')
      const source = (await state()).doc, base = source.topics.find(t => t.id === 'branch-a').notes ?? ''
      const rawSource = await page.evaluate(id => localStorage.getItem('omm.project.' + id), source.project_id)
      await page.getByRole('textbox', { name: 'Xem trước ghi chú' }).focus()
      const note = page.getByRole('textbox', { name: 'Nội dung ghi chú Markdown' })
      await note.fill('Old intermediate note')
      await page.waitForFunction(id => Object.values(localStorage).some(raw => {
        try { const j = JSON.parse(raw); return j?.project_id === id && j.field === 'notes' && j.draft_text === 'Old intermediate note' } catch { return false }
      }), source.project_id)
      await note.dispatchEvent('compositionstart', { data: '' }); await note.fill(base)
      if (route === 'leave-cancel') {
        await page.getByTitle('Mở menu ứng dụng (Alt+F10)', { exact: true }).click()
        await page.locator('button[data-menu-id="A01"]').click()
        await page.waitForFunction(() => !!window.__ommUseApp.getState().leavePrompt)
      }
      await page.evaluate(() => {
        window.__p2LockHeld = false
        void navigator.locks.request('omm.storage.write', async () => {
          window.__p2LockHeld = true
          await new Promise(resolve => { window.__p2ReleaseLock = resolve })
        })
      })
      await page.waitForFunction(() => window.__p2LockHeld)
      try {
        await note.dispatchEvent('compositionend', { data: base })
        if (route === 'leave-cancel') await page.getByRole('button', { name: 'Hủy', exact: true }).click()
        const waiting = await page.evaluate(() => {
          const event = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(event)
          const st = window.__ommUseApp.getState()
          return { blocked: event.defaultPrevented, cleanShutdown: localStorage.getItem('omm.cleanShutdown'), tasks: st._notesJournalReconciliations }
        })
        assert.equal(waiting.blocked, true); assert.notEqual(waiting.cleanShutdown, '1'); assert(waiting.tasks.length > 0)
        assert.match(await page.getByTitle('Trạng thái lưu dự án', { exact: true }).innerText(), /Chưa lưu/)
        await page.screenshot({ path: path.join(evidence, `ime-reverted-pending-${route}.png`) })
        await page.evaluate(() => window.__p2ReleaseLock())
        await page.waitForFunction(() => window.__ommUseApp.getState()._notesJournalReconciliations.length === 0)
        assert.match(await page.getByTitle('Trạng thái lưu dự án', { exact: true }).innerText(), /Đã lưu/)
        const after = await state(); assert.deepEqual(after.doc, source); assert.equal(after.history, 0)
        const storageProof = await page.evaluate(id => ({ raw: localStorage.getItem('omm.project.' + id), journals: Object.values(localStorage).filter(raw => {
          try { const j = JSON.parse(raw); return j?.project_id === id && j.journal_schema_version === 1 } catch { return false }
        }) }), source.project_id)
        assert.equal(storageProof.raw, rawSource); assert.deepEqual(storageProof.journals, [])
        await page.reload()
        await page.waitForFunction(id => window.__ommUseApp?.getState().hydrated && window.__ommUseApp.getState().doc?.project_id === id, source.project_id)
        const recovery = await page.evaluate(() => window.__ommUseApp.getState().recovery)
        assert.equal(recovery.candidates.some(c => c.draft?.draft_text === 'Old intermediate note'), false)
        assert.equal(await page.getByRole('dialog', { name: 'Khôi phục dữ liệu', exact: true }).count(), 0)
        assert.deepEqual((await state()).doc, source)
        revertedProofs.push({ route, base, waiting, after, storageProof, recovery })
      } finally { await page.evaluate(() => window.__p2ReleaseLock?.()) }
    }
    fs.writeFileSync(path.join(evidence, 'ime-reverted-proof.json'), JSON.stringify(revertedProofs, null, 2))
    const threeFixes = []
    const notesJournals = id => page.evaluate(id => Object.entries(localStorage).flatMap(([key, raw]) => {
      try { const record = JSON.parse(raw); return record?.journal_schema_version === 1 && record.project_id === id && record.field === 'notes' ? [{ key, raw, record }] : [] } catch { return [] }
    }), id)
    async function prepareUnsavedNotes() {
      await seed(); await select('Alpha'); await inspector('Nội dung')
      const source = (await state()).doc
      await page.getByRole('textbox', { name: 'Xem trước ghi chú' }).focus()
      let note = page.getByRole('textbox', { name: 'Nội dung ghi chú Markdown' })
      await note.fill('Unsaved base'); await note.press('Control+Enter')
      await page.getByRole('textbox', { name: 'Xem trước ghi chú' }).focus()
      note = page.getByRole('textbox', { name: 'Nội dung ghi chú Markdown' })
      await note.fill('Old intermediate note')
      await page.waitForFunction(id => Object.values(localStorage).some(raw => {
        try { const j = JSON.parse(raw); return j?.project_id === id && j.draft_text === 'Old intermediate note' } catch { return false }
      }), source.project_id)
      await note.dispatchEvent('compositionstart', { data: '' }); await note.fill('Unsaved base')
      return { source, note }
    }
    const undoFixture = await prepareUnsavedNotes()
    await page.evaluate(() => {
      window.__p2LockHeld = false
      void navigator.locks.request('omm.storage.write', async () => {
        window.__p2LockHeld = true; await new Promise(resolve => { window.__p2ReleaseLock = resolve })
      })
    })
    await page.waitForFunction(() => window.__p2LockHeld)
    try {
      await undoFixture.note.dispatchEvent('compositionend', { data: 'Unsaved base' })
      await page.getByRole('button', { name: /^Hoàn tác/ }).click()
    } finally { await page.evaluate(() => window.__p2ReleaseLock()) }
    await page.evaluate(() => navigator.locks.request('omm.storage.write', () => {}))
    await page.getByTitle('Lưu dự án (Ctrl+S)', { exact: true }).click()
    await page.waitForFunction(() => window.__ommUseApp.getState().saveStatus === 'clean' && window.__ommUseApp.getState()._notesJournalReconciliations.length === 0)
    const savedUndo = await state()
    assert.deepEqual(savedUndo.doc.topics, undoFixture.source.topics)
    assert.deepEqual(savedUndo.doc.assets, undoFixture.source.assets); assert.deepEqual(savedUndo.doc.crosslinks, undoFixture.source.crosslinks)
    assert.deepEqual(await notesJournals(undoFixture.source.project_id), [])
    await page.screenshot({ path: path.join(evidence, 'three-fixes-undo-saved.png') })
    await page.reload()
    await page.waitForFunction(id => window.__ommUseApp?.getState().hydrated && window.__ommUseApp.getState().doc?.project_id === id, undoFixture.source.project_id)
    const undoRecovery = await page.evaluate(() => window.__ommUseApp.getState().recovery)
    assert.deepEqual(undoRecovery.candidates, [])
    assert.equal(await page.getByRole('dialog', { name: 'Khôi phục dữ liệu', exact: true }).count(), 0)
    threeFixes.push({ case: 'R3-undo-save-reload', source: undoFixture.source, saved: savedUndo, recovery: undoRecovery })
    for (const inputAfterFailure of [false, true]) {
      const f = await prepareUnsavedNotes()
      await f.note.dispatchEvent('compositionend', { data: 'Unsaved base' })
      await page.waitForFunction(() => window.__ommUseApp.getState()._notesJournalReconciliations.some(t => t.phase === 'waiting-save'))
      await page.evaluate(() => {
        window.__jr3StorageWrite = Storage.prototype.setItem
        Storage.prototype.setItem = function(key, value) {
          if (key === 'omm.registry.v3') throw Error('QA_JR3_METADATA')
          window.__jr3StorageWrite.call(this, key, value)
        }
        const st = window.__ommUseApp.getState()
        window.__ommUseApp.setState({ settings: { ...st.settings, autosaveEnabled: true, autosaveIntervalMs: 5 } }); st.scheduleAutosave()
      })
      try { await page.waitForFunction(() => window.__ommUseApp.getState().saveStatus === 'error') }
      finally { await page.evaluate(() => { Storage.prototype.setItem = window.__jr3StorageWrite }) }
      if (inputAfterFailure) {
        await f.note.fill('Later canceled input')
        await page.waitForFunction(id => Object.values(localStorage).some(raw => {
          try { const j = JSON.parse(raw); return j?.project_id === id && j.draft_text === 'Later canceled input' } catch { return false }
        }), f.source.project_id)
      }
      const beforeCancel = await notesJournals(f.source.project_id)
      const failedProof = await page.evaluate(() => window.__ommUseApp.getState()._notesSaveVerification)
      await f.note.press('Escape')
      await page.evaluate(() => navigator.locks.request('omm.storage.write', () => {}))
      assert.deepEqual(await notesJournals(f.source.project_id), beforeCancel)
      assert.deepEqual(await page.evaluate(() => window.__ommUseApp.getState()._notesSaveVerification), failedProof)
      await page.screenshot({ path: path.join(evidence, `three-fixes-metadata-retained-${inputAfterFailure}.png`) })
      await page.getByTitle('Lưu dự án (Ctrl+S)', { exact: true }).click()
      await page.waitForFunction(() => {
        const st = window.__ommUseApp.getState()
        return st.saveStatus === 'clean' && !st._notesSaveVerification && st._notesJournalReconciliations.length === 0
      })
      const afterSave = await state()
      assert.deepEqual(await notesJournals(f.source.project_id), [])
      assert.equal(afterSave.doc.topics.find(t => t.id === 'branch-a').notes, 'Unsaved base')
      assert.equal(afterSave.history, 1)
      assert.deepEqual(afterSave.doc.assets, f.source.assets); assert.deepEqual(afterSave.doc.crosslinks, f.source.crosslinks)
      const stored = await page.evaluate(id => ({ doc: JSON.parse(localStorage.getItem('omm.project.' + id)), meta: JSON.parse(localStorage.getItem('omm.registry.v3')).find(m => m.id === id) }), f.source.project_id)
      assert.deepEqual(stored.doc, afterSave.doc); assert.equal(stored.meta.revision, afterSave.doc.document_revision)
      threeFixes.push({ case: 'R2-metadata-cancel-retry', inputAfterFailure, beforeCancel, failedProof, afterSave, stored })
    }
    fs.writeFileSync(path.join(evidence, 'three-fixes-proof.json'), JSON.stringify(threeFixes, null, 2))
  })
  await check('07-drawing-double-click', async () => {
    await seed({ layout: { ...fixture.a.layout, kind: 'freeform' } })
    const canvas = page.locator('[data-omm-canvas]'); const box = await canvas.boundingBox()
    await canvas.click({ position: { x: box.width - 50, y: 100 } }); await page.keyboard.press('p')
    const before = await state()
    await page.locator('svg text').filter({ hasText: /^Alpha$/ }).first().dblclick()
    assert.equal((await state()).editor, null)
    await canvas.dblclick({ position: { x: box.width - 60, y: 100 } })
    assert.equal((await state()).doc.topics.length, before.doc.topics.length)
    await page.keyboard.press('v'); await select('Alpha'); await page.keyboard.press('F2')
    await page.getByRole('textbox', { name: 'Sửa tiêu đề node', exact: true }).waitFor()
    await page.keyboard.press('Escape')
  })
  await check('08-layout-picker-blocks-background-shortcuts', async () => {
    await seed(); await select('Alpha')
    const before = await state()
    await page.getByRole('button', { name: /^Bố cục/ }).click()
    await page.getByRole('region', { name: 'Chọn bố cục sơ đồ' }).waitFor()
    // Focus the canvas while retaining the popover; exercise background key routing.
    await page.locator('[data-omm-canvas]').focus()
    await page.keyboard.press('Enter'); await page.keyboard.press('Delete'); await page.keyboard.press('Control+v')
    const during = await state()
    assert.equal(during.layoutPickerOpen, true); assert.deepEqual(during.doc, before.doc); assert.equal(during.history, before.history)
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: /^Bố cục/ }).click()
    await page.getByRole('region', { name: 'Chọn bố cục sơ đồ' }).getByRole('button', { name: /^Tree/ }).press('Enter')
    assert.equal((await state()).layoutPickerOpen, false)
  })
  await check('09-header-widths-and-status', async () => {
    await seed()
    const observations = []
    for (const width of [768, 845, 900, 1024, 1280]) {
      await page.setViewportSize({ width, height: 800 })
      for (const status of ['clean', 'dirty', 'conflict']) {
        await page.evaluate(status => window.__ommUseApp.setState({ saveStatus: status }), status)
        const geometry = await page.locator('header').evaluate(el => {
          const left = el.firstElementChild.getBoundingClientRect(), right = el.lastElementChild.getBoundingClientRect()
          return { leftRight: left.right, rightLeft: right.left, leftWidth: left.width, scroll: el.firstElementChild.scrollWidth }
        })
        assert(geometry.leftRight <= geometry.rightLeft)
        observations.push({ width, status, ...geometry })
      }
    }
    fs.writeFileSync(path.join(evidence, 'header-geometry.json'), JSON.stringify(observations, null, 2))
    await page.setViewportSize({ width: 900, height: 800 })
  })
  await check('11-wrap-auto-explicit-and-clear', async () => {
    await seed(); await select('Alpha'); await inspector('Chữ')
    const input = page.getByRole('textbox', { name: /^Bề rộng wrap/ })
    assert.equal(await input.inputValue(), '')
    const before = await state()
    await input.focus(); await input.press('Tab'); assert.equal((await state()).history, before.history)
    await input.fill('240'); await input.press('Enter'); assert.equal(await input.inputValue(), '240')
    await input.fill(''); await input.press('Enter'); assert.equal(await input.inputValue(), '')
    assert.equal((await state()).doc.topics.find(t => t.id === 'branch-a').style.text.wrap_width_world, null)
  })
  await check('12-url-invalid-valid-escape-and-switch', async () => {
    await seed(); await select('Alpha'); await inspector('Nội dung')
    const input = page.getByPlaceholder('https://…'); const before = await state()
    await input.fill('example.com'); await input.press('Enter')
    assert.equal(await input.inputValue(), 'example.com'); assert.equal(await input.getAttribute('aria-invalid'), 'true')
    assert.equal((await state()).history, before.history)
    await input.press('Escape'); assert.equal(await input.inputValue(), '')
    await input.fill('https://example.com'); await input.press('Enter')
    assert.equal((await state()).doc.topics.find(t => t.id === 'branch-a').url, 'https://example.com')
    await input.fill('javascript:alert(1)'); await input.press('Enter'); assert.equal(await input.getAttribute('aria-invalid'), 'true')
    await select('Beta'); assert.equal(await page.getByPlaceholder('https://…').inputValue(), '')
  })
  await check('13-branch-side-context-and-undo', async () => {
    await seed(); await select('Alpha'); await inspector('Nhánh')
    const side = page.getByRole('group', { name: 'Bên nhánh (Balanced)', exact: true })
    assert.equal(await side.getByRole('button', { name: 'Trái', exact: true }).isEnabled(), false)
    await seed({ layout: { ...fixture.a.layout, kind: 'balanced', direction: 'both' } })
    await select('Alpha'); await inspector('Nhánh')
    const left = page.getByRole('group', { name: 'Bên nhánh (Balanced)', exact: true }).getByRole('button', { name: 'Trái', exact: true })
    assert.equal(await left.isEnabled(), true); await left.click()
    assert.equal((await state()).doc.topics.find(t => t.id === 'branch-a').branch_side, 'left')
    await page.getByRole('button', { name: /^Hoàn tác/ }).click()
    assert.equal((await state()).doc.topics.find(t => t.id === 'branch-a').branch_side, 'auto')
  })
  await check('02-03-06-10-export-preview-and-files', async () => {
    const topics = structuredClone(fixture.a.topics)
    topics[0].text += '\u000b'
    const drawings = [{ id: 'far', kind: 'pen', points: [{ x: 20000, y: 20000 }, { x: 20100, y: 20100 }], color: '#ff0000', width_world: 2, opacity: 1, layer_order: 0 }]
    await seed({ topics, drawings }); const source = (await state()).doc
    await page.keyboard.press('Control+e')
    const dialog = page.getByRole('dialog', { name: 'Xuất tệp', exact: true }); await dialog.waitFor()
    assert.equal(await dialog.getByRole('checkbox', { name: 'Bật Auto Fit' }).count(), 0)
    await dialog.locator('select').first().selectOption('opml')
    assert.match(await dialog.innerText(), /Bản xuất OPML đã loại 1 ký tự/)
    let download = page.waitForEvent('download'); await dialog.getByRole('button', { name: 'Xuất file', exact: true }).click()
    const opml = await download; await opml.saveAs(path.join(evidence, 'sanitized.opml'))
    await page.keyboard.press('Control+e'); await dialog.waitFor(); await dialog.locator('select').first().selectOption('pdf')
    await dialog.getByRole('group', { name: 'Khổ giấy', exact: true }).getByRole('button', { name: 'A4', exact: true }).click()
    await dialog.getByRole('button', { name: 'Nhiều trang', exact: true }).click()
    assert.equal(await dialog.getByRole('button', { name: 'Xuất file', exact: true }).isEnabled(), false)
    assert.match(await dialog.innerText(), /64 trang/)
    const exclude = dialog.getByRole('button', { name: 'Loại khỏi lần xuất', exact: true })
    await exclude.click(); await exclude.click()
    assert.equal(await exclude.getAttribute('aria-pressed'), 'true'); assert.match(await dialog.innerText(), /Đã loại/)
    assert.equal(await dialog.getByRole('button', { name: 'Xuất file', exact: true }).isEnabled(), true)
    await dialog.getByRole('button', { name: 'Giữ', exact: true }).click(); assert.equal(await exclude.getAttribute('aria-pressed'), 'false')
    await exclude.click(); await dialog.getByRole('button', { name: /Một trang/ }).click()
    download = page.waitForEvent('download'); await dialog.getByRole('button', { name: 'Xuất file', exact: true }).click()
    await (await download).saveAs(path.join(evidence, 'small.pdf'))
    assert.deepEqual((await state()).doc, source)
  })
} finally { await browser.close() }
assert.equal(results.filter(r => r.status === 'FAIL').length, 0, 'Some browser regressions failed')
assert.deepEqual(runtimeErrors, [])
