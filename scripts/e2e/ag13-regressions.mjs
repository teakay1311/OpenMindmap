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
  if (process.env.OMM_TEST_SCOPE === 'ime-p1' && name !== '01b-ime-journal-and-recovery') return
  try { await fn(); results.push({ name, status: 'PASS' }); console.log('PASS', name) }
  catch (e) { results.push({ name, status: 'FAIL', error: e.stack }); console.log('FAIL', name, e.message) }
  await page.screenshot({ path: path.join(evidence, name + '.png') })
  fs.writeFileSync(path.join(evidence, 'results.json'), JSON.stringify({ results, runtimeErrors }, null, 2))
}
try {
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
