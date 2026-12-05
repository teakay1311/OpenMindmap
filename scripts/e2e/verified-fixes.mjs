/* OMM_PLAYWRIGHT_MODULE points at an existing Playwright installation; no dependency install. */
import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
const { chromium } = await import(process.env.OMM_PLAYWRIGHT_MODULE ? pathToFileURL(path.join(process.env.OMM_PLAYWRIGHT_MODULE, 'index.mjs')).href : 'playwright')
const fixture = JSON.parse(fs.readFileSync(new URL('../../tests/fixtures/verified-projects.json', import.meta.url), 'utf8'))
const origin = process.env.OMM_TEST_URL || 'http://127.0.0.1:4328'
const evidence = process.env.OMM_TEST_EVIDENCE || '/private/tmp/openmindmap-fixes-20261108/browser'
fs.mkdirSync(evidence, { recursive: true })
const results = [], runtimeErrors = []
let browser, context, page
function attach(p) { p.setDefaultTimeout(8000); p.on('dialog', d => d.accept()); p.on('pageerror', e => runtimeErrors.push(e.message)); return p }
async function check(name, fn) {
  try { await fn(); results.push({ name, status: 'PASS' }); console.log('PASS', name) }
  catch (error) { results.push({ name, status: 'FAIL', error: error.stack }); console.log('FAIL', name, error.message.slice(0, 200)); await page.screenshot({ path: path.join(evidence, name.replace(/[^a-z0-9-]/gi, '_') + '.png') }).catch(() => {}) }
  fs.writeFileSync(path.join(evidence, 'results.json'), JSON.stringify({ origin, results, runtimeErrors }, null, 2))
}
async function seed(auto = false, logic = false) {
  await page.goto(origin)
  await page.evaluate(({ F, auto, logic }) => {
    localStorage.clear()
    if (logic) F.a.layout = { ...F.a.layout, kind: 'logic', direction: 'right' }
    for (const doc of [F.a, F.b]) localStorage.setItem('omm.project.' + doc.project_id, JSON.stringify(doc))
    localStorage.setItem('omm.registry.v3', JSON.stringify(F.registry))
    localStorage.setItem('omm.settings.v3', JSON.stringify({ ...F.settings, lastProjectId: F.a.project_id, autosaveEnabled: auto }))
    localStorage.setItem('omm.cleanShutdown', '1')
  }, { F: fixture, auto, logic })
  await page.reload(); await page.locator('svg text').filter({ hasText: /^Alpha$/ }).first().waitFor()
}
async function select(text, p = page) { await p.locator('svg text').filter({ hasText: new RegExp('^' + text + '$') }).first().click() }
async function edit(text, p = page) { await select('Alpha', p); await p.keyboard.press('F2'); await p.locator('textarea').fill(text); await p.keyboard.press('Enter') }
async function disk(id = fixture.a.project_id) { return page.evaluate(id => JSON.parse(localStorage.getItem('omm.project.' + id)), id) }
async function save(text, id = fixture.a.project_id, p = page) {
  await p.keyboard.press('Control+s')
  await p.waitForFunction(({ id, text }) => { const d = JSON.parse(localStorage.getItem('omm.project.' + id)); return d && (!text || d.topics.some(t => t.text === text)) }, { id, text })
  await p.getByTitle('Trạng thái lưu dự án', { exact: true }).filter({ hasText: 'Đã lưu' }).waitFor()
}
async function upload(name, buffer) {
  await page.keyboard.press('Control+i')
  await page.getByRole('dialog', { name: 'Nhập dự án' }).waitFor()
  await page.locator('input[type=file]').setInputFiles({ name, mimeType: 'text/plain', buffer: Buffer.from(buffer) })
}
async function exportFile(format, suffix) {
  await page.keyboard.press('Control+e')
  const d = page.getByRole('dialog', { name: 'Xuất tệp' }); await d.waitFor()
  await d.locator('select').first().selectOption(format)
  const waiting = page.waitForEvent('download')
  await d.getByRole('button', { name: 'Xuất file', exact: true }).click()
  const file = await waiting; const target = path.join(evidence, suffix + '.' + format)
  await file.saveAs(target); assert(fs.statSync(target).size > 0); return target
}
;(async () => {
  browser = await chromium.launch({ executablePath: process.env.OMM_CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true })
  context = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true })
  page = attach(await context.newPage())
  await check('multi-branch-marquee-copy-paste', async () => {
    await seed(false, true)
    const topic = text => page.locator('svg text').filter({ hasText: new RegExp('^' + text + '$') }).first()
    await select('Alpha'); await page.keyboard.press('Control+c')
    const a = await topic('Alpha').boundingBox(), b = await topic('Beta').boundingBox()
    assert(a && b)
    await page.mouse.move(Math.min(a.x, b.x) - 45, Math.min(a.y, b.y) - 24)
    await page.mouse.down()
    await page.mouse.move(Math.max(a.x + a.width, b.x + b.width) + 40, Math.max(a.y + a.height, b.y + b.height) + 30, { steps: 12 })
    await page.mouse.up(); await page.keyboard.press('Control+c')
    await select('Audit A'); await page.keyboard.press('Control+v'); await save()
    const result = await disk(), added = result.topics.filter(t => !fixture.a.topics.some(old => old.id === t.id))
    assert.equal(added.length, 3)
    const alpha = added.find(t => t.text === 'Alpha'), beta = added.find(t => t.text === 'Beta'), leaf = added.find(t => t.text === 'Lá nhỏ')
    assert(alpha && beta && leaf)
    assert.equal(alpha.parent_id, result.central_topic_id); assert.equal(beta.parent_id, result.central_topic_id)
    assert.equal(leaf.parent_id, alpha.id)
    assert(result.crosslinks.some(c => c.source === alpha.id && c.target === beta.id))
    await page.keyboard.press('Control+z'); await save()
    assert.equal((await disk()).topics.length, fixture.a.topics.length)
    await page.keyboard.press('Control+y'); await save()
    assert.equal((await disk()).topics.length, result.topics.length)
  })
  await check('new-node-title-selection', async () => {
    await seed(false, true); await select('Audit A'); await page.keyboard.press('Tab')
    const editor = page.getByRole('textbox', { name: 'Sửa tiêu đề node', exact: true })
    const selected = () => page.waitForFunction(() => {
      const t = document.querySelector('textarea[aria-label="Sửa tiêu đề node"]')
      return t && document.activeElement === t && t.selectionStart === 0 && t.selectionEnd === t.value.length && t.value.length > 0
    })
    await selected(); await page.keyboard.type('QA'); assert.equal(await editor.inputValue(), 'QA')
    await page.keyboard.press('ArrowLeft')
    await page.waitForTimeout(100)
    assert.deepEqual(await editor.evaluate(t => [t.selectionStart, t.selectionEnd]), [1, 1])
    await page.keyboard.press('Enter'); await page.keyboard.press('Enter'); await selected()
    await page.keyboard.insertText('Tiếng Việt'); assert.equal(await editor.inputValue(), 'Tiếng Việt')
    await page.keyboard.press('Enter'); await save('Tiếng Việt')
    await select('Alpha'); await page.keyboard.press('F2')
    assert(await editor.evaluate(t => t.selectionStart === t.selectionEnd))
    await page.keyboard.press('Escape')
  })
  if (process.env.OMM_TEST_SCOPE === 'two-ui') {
    if (results.some(r => r.status === 'FAIL') || runtimeErrors.length) process.exitCode = 1
    return
  }
  for (let run = 1; run <= 2; run++) {
    await check('B01-save-cancel-discard-' + run, async () => {
      await seed(); await edit('Unsaved')
      await page.getByText('Audit B', { exact: true }).first().click()
      const d = page.getByRole('dialog', { name: 'Thay đổi chưa lưu' }); await d.waitFor()
      await d.getByRole('button', { name: 'Hủy', exact: true }).click(); await select('Unsaved')
      await page.getByText('Audit B', { exact: true }).first().click()
      await page.getByRole('button', { name: 'Lưu và tiếp tục', exact: true }).click()
      await page.locator('svg text').filter({ hasText: /^Audit B$/ }).waitFor()
      await page.getByText('Audit A', { exact: true }).first().click(); await select('Unsaved')
      await page.keyboard.press('F2'); await page.locator('textarea').fill('Discarded'); await page.keyboard.press('Enter')
      await page.getByText('Audit B', { exact: true }).first().click()
      await page.getByRole('button', { name: 'Bỏ thay đổi', exact: true }).click()
      await page.locator('svg text').filter({ hasText: /^Audit B$/ }).waitFor()
      assert((await disk()).topics.some(t => t.text === 'Unsaved')); assert(!(await disk()).topics.some(t => t.text === 'Discarded'))
    })
    await check('B02-real-tabs-' + run, async () => {
      await seed(); const other = attach(await context.newPage())
      try {
        await other.goto(origin); await other.locator('svg text').filter({ hasText: /^Alpha$/ }).first().waitFor()
        await edit('One'); await edit('Two', other); await save('One')
        await other.getByText('Xung đột tệp', { exact: true }).first().waitFor()
        await other.keyboard.press('Control+s'); assert((await disk()).topics.some(t => t.text === 'One'))
        await other.getByRole('button', { name: 'Lưu thành', exact: true }).click()
        await other.locator('svg text').filter({ hasText: /^Two$/ }).first().waitFor()
        await other.getByTitle('Trạng thái lưu dự án', { exact: true }).filter({ hasText: 'Đã lưu' }).waitFor()
        const docs = await other.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith('omm.project.')).map(k => JSON.parse(localStorage.getItem(k))))
        assert(docs.some(d => d.project_id !== fixture.a.project_id && d.topics.some(t => t.text === 'Two')))
      } finally { await other.close() }
    })
    await check('B03-image-clipboard-' + run, async () => {
      await seed(); await select('Alpha'); await page.locator('button[title="Kiểu (Inspector)"]').click()
      const inspector = page.locator('aside[aria-label="Inspector"]')
      await inspector.getByRole('button', { name: 'Ảnh và biểu tượng', exact: true }).click()
      await inspector.locator('input[type=file]').setInputFiles({ name: 'pixel.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/azoAAAAASUVORK5CYII=', 'base64') })
      await inspector.locator('img').waitFor(); await select('Alpha'); await page.keyboard.press('Control+c')
      await page.getByText('Audit B', { exact: true }).first().click(); await page.getByRole('button', { name: 'Lưu và tiếp tục', exact: true }).click()
      await page.locator('svg text').filter({ hasText: /^Audit B$/ }).waitFor(); await page.keyboard.press('Control+v')
      await page.locator('svg text').filter({ hasText: /^Alpha$/ }).first().waitFor(); await save('Alpha', fixture.b.project_id)
      let d = await disk(fixture.b.project_id), alpha = d.topics.find(t => t.text === 'Alpha')
      assert.equal(alpha.parent_id, d.central_topic_id); assert(d.assets.some(a => a.id === alpha.image.asset_id))
      await page.keyboard.press('Control+z'); await page.keyboard.press('Control+y'); await save('Alpha', fixture.b.project_id)
      d = await disk(fixture.b.project_id); assert(d.assets.some(a => a.id === d.topics.find(t => t.text === 'Alpha').image.asset_id))
    })
    await check('B04-revision-' + run, async () => {
      await seed(); const revisions = [(await disk()).document_revision]
      for (const text of ['A', 'B', 'C']) { const old = page.locator('svg text').filter({ hasText: new RegExp('^' + (text === 'A' ? 'Alpha' : text === 'B' ? 'A' : 'B') + '$') }).first(); await old.click(); await page.keyboard.press('F2'); await page.locator('textarea').fill(text); await page.keyboard.press('Enter'); await save(text); revisions.push((await disk()).document_revision) }
      for (const text of ['B', 'A', 'Alpha']) { await page.keyboard.press('Control+z'); await save(text); revisions.push((await disk()).document_revision) }
      for (const text of ['A', 'B', 'C']) { await page.keyboard.press('Control+y'); await save(text); revisions.push((await disk()).document_revision) }
      assert(revisions.every((v, i) => !i || v > revisions[i - 1]))
    })
    await check('B05-search-and-B10-modal-' + run, async () => {
      await seed(); await page.keyboard.press('Control+,'); const d = page.getByRole('dialog', { name: 'Cài đặt' }); await d.waitFor()
      const before = await page.evaluate(() => localStorage.getItem('omm.registry.v3'))
      await d.getByRole('button', { name: 'Mind Map', exact: true }).focus(); await page.keyboard.press('Control+n')
      assert.equal(await page.evaluate(() => localStorage.getItem('omm.registry.v3')), before)
      const query = d.getByPlaceholder('Tìm cài đặt…'); await query.fill('zzzz-no-match')
      await d.getByText('Không tìm thấy cài đặt phù hợp.', { exact: true }).waitFor()
      await query.fill('Ctrl+Z Pan'); await d.getByText('Không tìm thấy cài đặt phù hợp.', { exact: true }).waitFor(); await query.fill('luu tru backup'); await d.getByText('Số backup giữ lại', { exact: true }).waitFor()
      assert.equal(await d.getByText('Giảm chuyển động', { exact: true }).count(), 0)
      await query.press('Escape'); assert.equal(await query.inputValue(), '')
      await d.getByRole('button', { name: 'Đóng', exact: true }).last().click()
    })
    await check('B06-registry-error-and-retry-' + run, async () => {
      await seed(); await page.evaluate(() => { window.__qaSetItem = Storage.prototype.setItem; Storage.prototype.setItem = function(k, v) { if (k === 'omm.registry.v3') throw new DOMException('TEST_QUOTA', 'QuotaExceededError'); return window.__qaSetItem.call(this, k, v) } })
      try { await edit('Retained'); await page.keyboard.press('Control+s'); await page.getByText('Lỗi lưu', { exact: true }).first().waitFor(); assert.match(await page.locator('body').innerText(), /cập nhật danh sách dự án/); assert((await disk()).topics.some(t => t.text === 'Retained')) }
      finally { await page.evaluate(() => { Storage.prototype.setItem = window.__qaSetItem }) }
      await save('Retained')
    })
    await check('B07-saveas-error-and-retry-' + run, async () => {
      await seed(); await page.evaluate(() => { window.__qaSetItem = Storage.prototype.setItem; Storage.prototype.setItem = function(k, v) { if (k.startsWith('omm.project.')) throw new DOMException('TEST_QUOTA', 'QuotaExceededError'); return window.__qaSetItem.call(this, k, v) } })
      try { await page.keyboard.press('Control+Shift+s'); await page.getByText('Lưu dự án thất bại', { exact: true }).first().waitFor(); assert.match(await page.locator('body').innerText(), /ghi và xác thực dự án/); assert.equal((await disk()).name, 'Audit A') }
      finally { await page.evaluate(() => { Storage.prototype.setItem = window.__qaSetItem }) }
      await page.keyboard.press('Control+Shift+s'); await page.getByTitle('Trạng thái lưu dự án', { exact: true }).filter({ hasText: 'Đã lưu' }).waitFor()
      await page.locator('svg text').filter({ hasText: /^Alpha$/ }).first().waitFor()
    })
    await check('B08-duplicate-json-' + run, async () => {
      await seed(); const d = structuredClone(fixture.a); d.topics[2].id = d.topics[1].id
      const before = await page.evaluate(() => localStorage.getItem('omm.registry.v3'))
      await upload('duplicate.json', JSON.stringify(d)); await page.getByText(/ID topic trùng/).first().waitFor()
      assert.equal(await page.evaluate(() => localStorage.getItem('omm.registry.v3')), before)
    })
    await check('B09-font-and-exports-' + run, async () => {
      await seed(); await select('Alpha'); await page.locator('button[title="Kiểu (Inspector)"]').click()
      const panel = page.locator('aside[aria-label="Inspector"]')
      await panel.locator('select').first().selectOption('Georgia, serif')
      await panel.getByRole('button', { name: 'Bold', exact: true }).click(); await panel.locator('button[title="Nghiêng toàn bộ tiêu đề"]').click()
      const computed = await page.locator('svg text').filter({ hasText: /^Alpha$/ }).first().evaluate(e => ({ family: getComputedStyle(e).fontFamily, weight: getComputedStyle(e).fontWeight, style: getComputedStyle(e).fontStyle }))
      assert(computed.family.includes('Georgia')); assert.equal(computed.weight, '700'); assert.equal(computed.style, 'italic')
      const file = await exportFile('svg', 'font-' + run), svg = fs.readFileSync(file, 'utf8')
      assert(svg.includes('font-family="Georgia, serif"')); assert(svg.includes('font-weight="700" font-style="italic"'))
      await exportFile('png', 'font-' + run); await exportFile('pdf', 'font-' + run)
    })
    await check('B11-large-preview-' + run, async () => {
      await seed(); const d = structuredClone(fixture.a); d.topics[1].notes = 'A'.repeat(6 * 1024 * 1024)
      await upload('large.json', JSON.stringify(d)); await page.getByText('Tên dự án', { exact: true }).waitFor()
      assert.equal(await page.evaluate(() => sessionStorage.getItem('omm.importCache')), null)
      assert.equal(await page.getByRole('dialog').getByRole('button', { name: 'Tạo dự án', exact: true }).isEnabled(), true)
    })
    await check('B12-pointer-and-keyboard-menu-' + run, async () => {
      await seed(); await page.locator('svg text').filter({ hasText: /^Beta$/ }).first().click({ button: 'right' })
      await page.getByRole('button', { name: 'Chèn cha', exact: true }).click(); await save()
      assert.equal((await disk()).topics.length, 5)
      await seed(); await page.locator('svg text').filter({ hasText: /^Beta$/ }).first().click({ button: 'right' })
      const button = page.getByRole('button', { name: 'Chèn cha', exact: true }); await button.focus(); await button.press('Enter'); await save()
      assert.equal((await disk()).topics.length, 5); assert((await disk()).topics.find(t => t.id === 'branch-b').parent_id !== fixture.a.central_topic_id)
    })
  }
  await check('lock-timeout-real-browser', async () => {
    await seed(); const other = attach(await context.newPage()); await other.goto(origin)
    try {
      await other.evaluate(() => { window.__lockHeld = false; window.__hold = navigator.locks.request('omm.storage.write', () => new Promise(resolve => { window.__release = resolve; window.__lockHeld = true })) })
      await other.waitForFunction(() => window.__lockHeld)
      await edit('Timeout'); await page.keyboard.press('Control+s'); await page.getByText('Lỗi lưu', { exact: true }).first().waitFor({ timeout: 10000 })
      assert((await disk()).topics.some(t => t.text === 'Alpha'))
      await other.evaluate(() => window.__release()); await save('Timeout')
    } finally { await other.close() }
  })

  for (const [kind, label] of [['balanced', 'Balanced'], ['logic', 'Logic'], ['tree', 'Tree'], ['organization', 'Organization'], ['radial', 'Radial'], ['fishbone', 'Fishbone'], ['timeline', 'Timeline'], ['freeform', 'Free-form'], ['flowchart', 'Flowchart'], ['brace', 'Brace Map'], ['concept', 'Concept Map'], ['matrix', 'Matrix Map']]) await check('regression-layout-' + kind, async () => {
    await seed(); await page.getByTitle(/^Bố cục \(/).click()
    await page.getByRole('button', { name: label, exact: true }).last().click(); await save()
    assert.equal((await disk()).layout.kind, kind); assert.equal((await disk()).topics.length, 4)
  })
  for (const [id, label] of [['modern-blue', 'Hiện đại Xanh'], ['colorful', 'Nhiều màu'], ['soft', 'Nhẹ nhàng'], ['monochrome', 'Đơn sắc'], ['dark-map', 'Bản đồ tối'], ['warm', 'Ấm'], ['nature', 'Thiên nhiên'], ['minimal', 'Tối giản']]) await check('regression-theme-' + id, async () => {
    await seed(); await page.locator('button[title="Kiểu (Inspector)"]').click()
    const inspector = page.locator('aside[aria-label="Inspector"]'); await inspector.getByRole('button', { name: 'Chủ đề', exact: true }).click()
    await inspector.getByRole('button', { name: label, exact: true }).click(); await save(); assert.equal((await disk()).theme_id, id)
  })
  for (const [tab, field, key, value] of [['Chung', 'Giảm chuyển động', 'reduceMotion', true], ['Mind Map', 'Bố cục mặc định cho dự án mới', 'defaultLayout', 'tree'], ['Mind Map', 'Chủ đề mặc định', 'defaultTheme', 'warm'], ['Canvas & Vẽ', 'Lưới mặc định', 'gridVisible', true], ['Canvas & Vẽ', 'Khoảng lưới', 'gridSpacing', 32], ['Canvas & Vẽ', 'Snap mặc định', 'snapToGrid', true], ['Canvas & Vẽ', 'Mini map mặc định', 'minimapDefault', true], ['Lưu trữ', 'Auto Save', 'autosaveEnabled', true], ['Lưu trữ', 'Khoảng Auto Save (ms)', 'autosaveIntervalMs', 1500], ['Lưu trữ', 'Số backup giữ lại', 'backupCount', 3], ['Lưu trữ', 'Draft Journal (khôi phục bản nháp đang gõ)', 'draftJournalEnabled', false]]) await check('regression-setting-' + key, async () => {
    await seed(); await page.keyboard.press('Control+,'); const d = page.getByRole('dialog', { name: 'Cài đặt' }); await d.getByRole('button', { name: tab, exact: true }).click()
    const control = d.getByText(field, { exact: true }).locator('..')
    if (typeof value === 'boolean') await control.locator('button').first().click()
    else if (typeof value === 'number') { await control.locator('input').fill(String(value)); await control.locator('input').press('Enter') }
    else await control.locator('select').selectOption(value)
    await page.waitForFunction(({ key, value }) => JSON.parse(localStorage.getItem('omm.settings.v3'))[key] === value, { key, value })
    await d.getByRole('button', { name: 'Đóng', exact: true }).last().click(); await page.reload(); await select('Alpha')
    assert.equal(await page.evaluate(key => JSON.parse(localStorage.getItem('omm.settings.v3'))[key], key), value)
  })
  for (const [label, text, verify] of [
    ['Chèn cha', 'Beta', d => d.topics.length === 5 && d.topics.find(t => t.id === 'branch-b').parent_id !== d.central_topic_id],
    ['Nhân bản chỉ node này', 'Beta', d => d.topics.length === 5],
    ['Nhân bản nhánh Ctrl+D', 'Alpha', d => d.topics.length === 6],
    ['Xuống cấp (Demote)', 'Beta', d => d.topics.find(t => t.id === 'branch-b').parent_id === 'branch-a'],
    ['Tách thành chủ đề nổi', 'Beta', d => d.topics.find(t => t.id === 'branch-b').parent_id === null],
    ['Xóa node này Nối các node con lên cha', 'Alpha', d => d.topics.length === 3 && d.topics.find(t => t.id === 'leaf-a').parent_id === d.central_topic_id],
    ['Thu gọn nhánh', 'Alpha', d => d.topics.find(t => t.id === 'branch-a').collapsed],
    ['Xóa cả nhánh Delete', 'Alpha', d => d.topics.length === 2 && d.crosslinks.length === 0],
  ]) await check('regression-menu-' + label, async () => {
    await seed(); await page.locator('svg text').filter({ hasText: new RegExp('^' + text + '$') }).first().click({ button: 'right' }); await page.getByRole('menu').getByRole('button', { name: label, exact: true }).click()
    if (label.startsWith('Xóa node này')) await page.getByRole('dialog', { name: 'Xác nhận' }).getByRole('button', { name: 'Xác nhận', exact: true }).click()
    await save(); assert(verify(await disk()))
    await page.keyboard.press('Control+z'); await save(); const d = await disk(); assert.deepEqual(d.topics, fixture.a.topics); assert.deepEqual(d.crosslinks, fixture.a.crosslinks)
    await page.keyboard.press('Control+y'); await save(); assert(verify(await disk()))
  })
  await check('regression-drawing-eraser', async () => {
    await seed(); await page.keyboard.press('p'); await page.mouse.move(700, 650); await page.mouse.down(); await page.mouse.move(1000, 650, { steps: 15 }); await page.mouse.up(); await save(); assert.equal((await disk()).drawings.length, 1)
    await page.keyboard.press('e'); await page.mouse.move(850, 640); await page.mouse.down(); await page.mouse.move(850, 665, { steps: 8 }); await page.mouse.up(); await save(); assert.equal((await disk()).drawings.length, 0)
    await page.keyboard.press('Control+z'); await save(); assert.equal((await disk()).drawings.length, 1); assert.equal((await disk()).topics.length, 4)
  })
  const exported = {}
  for (const format of ['json', 'md', 'opml', 'txt', 'svg', 'png', 'pdf']) await check('regression-export-' + format, async () => { await seed(); exported[format] = await exportFile(format, 'roundtrip-' + format) })
  for (const format of ['json', 'md', 'opml', 'txt']) await check('regression-import-' + format, async () => {
    assert(exported[format]); await seed(); await upload('roundtrip.' + format, fs.readFileSync(exported[format]))
    await page.getByText('Tên dự án', { exact: true }).waitFor(); await page.getByRole('dialog', { name: 'Nhập dự án' }).getByRole('button', { name: 'Tạo dự án', exact: true }).click()
    await page.getByRole('dialog', { name: 'Nhập dự án' }).waitFor({ state: 'hidden' })
    const doc = await page.evaluate(() => { const settings = JSON.parse(localStorage.getItem('omm.settings.v3')); return JSON.parse(localStorage.getItem('omm.project.' + settings.lastProjectId)) })
    assert.equal(doc.topics.length, 4); assert.equal(doc.topics.find(t => t.text === 'Lá nhỏ').parent_id, doc.topics.find(t => t.text === 'Alpha').id)
    if (format !== 'txt') { assert.equal(doc.topics.find(t => t.text === 'Alpha').notes, 'Ghi chú tiếng Việt'); assert.equal(doc.topics.find(t => t.text === 'Alpha').checkbox, false) }
    if (format === 'json') assert.equal(doc.crosslinks.length, 1)
  })
  await check('draft-cancel-restores-editor', async () => {
    await seed(); await select('Alpha'); await page.keyboard.press('F2'); await page.locator('textarea').fill('Draft not committed')
    await page.getByText('Audit B', { exact: true }).first().click(); await page.getByRole('dialog', { name: 'Thay đổi chưa lưu' }).waitFor()
    await page.getByRole('button', { name: 'Hủy', exact: true }).click()
    assert.equal(await page.locator('textarea').inputValue(), 'Draft not committed'); assert.equal((await disk()).topics.find(t => t.id === 'branch-a').text, 'Alpha'); await page.keyboard.press('Escape')
  })
  await check('app-menu-copy-regression', async () => {
    await seed(); await select('Alpha'); await page.locator('button[title="Mở menu ứng dụng (Alt+F10)"]').click(); await page.getByRole('button', { name: /Sao chép nhánh/ }).click()
    await page.getByText('Audit B', { exact: true }).first().click(); await page.locator('svg text').filter({ hasText: /^Audit B$/ }).waitFor(); await page.keyboard.press('Control+v'); await save('Alpha', fixture.b.project_id); assert.equal((await disk(fixture.b.project_id)).topics.length, 3)
  })
  for (const [mode, dark] of [['Tối', true], ['Sáng', false], ['Theo hệ thống', true]]) await check('appearance-' + mode, async () => {
    await seed(); await page.emulateMedia({ colorScheme: 'dark' }); await page.keyboard.press('Control+,'); const d = page.getByRole('dialog', { name: 'Cài đặt' }); await d.locator('button').filter({ hasText: new RegExp('^' + mode + '$') }).click()
    await page.waitForFunction(dark => document.documentElement.classList.contains('dark') === dark, dark); assert.equal((await disk()).theme_id, fixture.a.theme_id)
    await d.getByRole('button', { name: 'Đóng', exact: true }).last().click(); await page.emulateMedia({ colorScheme: null })
  })
  await check('reset-settings-preserves-project', async () => {
    await seed(); await page.keyboard.press('Control+,'); const d = page.getByRole('dialog', { name: 'Cài đặt' }); await d.getByRole('button', { name: 'Mind Map', exact: true }).click(); await d.locator('select').first().selectOption('tree')
    await page.waitForFunction(() => JSON.parse(localStorage.getItem('omm.settings.v3')).defaultLayout === 'tree'); await d.getByRole('button', { name: 'Đặt lại nhóm', exact: true }).click()
    await page.waitForFunction(() => JSON.parse(localStorage.getItem('omm.settings.v3')).defaultLayout === 'balanced'); await d.getByRole('button', { name: 'Khôi phục mặc định', exact: true }).click()
    await page.waitForFunction(() => JSON.parse(localStorage.getItem('omm.settings.v3')).autosaveEnabled === true); assert.deepEqual(await disk(), fixture.a)
  })
  for (const [key, kind] of [['h', 'highlighter'], ['l', 'line'], ['r', 'rect'], ['o', 'ellipse']]) await check('drawing-' + kind, async () => {
    await seed(); await page.keyboard.press(key); await page.mouse.move(650, 650); await page.mouse.down(); await page.mouse.move(850, 720, { steps: 12 }); await page.mouse.up(); await save()
    const d = await disk(); assert.equal(d.drawings.length, 1); assert.equal(d.drawings[0].kind, kind); await page.keyboard.press('Control+z'); await save(); assert.equal((await disk()).drawings.length, 0)
  })
  await check('trash-restore-preserves-document', async () => {
    await seed(); await page.getByText('Audit A', { exact: true }).first().click({ button: 'right' }); await page.getByRole('button', { name: 'Chuyển vào thùng rác', exact: true }).click()
    await page.getByRole('dialog', { name: 'Xác nhận' }).getByRole('button', { name: 'Xác nhận', exact: true }).click(); await page.locator('svg text').first().waitFor({ state: 'hidden' })
    await page.locator('button[title="Mở menu ứng dụng (Alt+F10)"]').click(); await page.getByRole('button', { name: /^Thùng rác/ }).click(); await page.getByRole('dialog', { name: 'Thùng rác' }).getByRole('button', { name: 'Khôi phục', exact: true }).click()
    await page.waitForFunction(id => localStorage.getItem('omm.project.' + id) !== null, fixture.a.project_id); assert.deepEqual(await disk(), fixture.a)
  })
  for (const mode of ['Khôi phục vào dự án', 'Khôi phục thành bản sao', 'Bỏ qua']) await check('recovery-' + mode, async () => {
    await seed(); await page.evaluate(F => { localStorage.setItem('omm.journal.' + F.a.project_id, JSON.stringify({ journal_schema_version: 1, project_id: F.a.project_id, node_id: 'branch-a', field: 'title', base_document_revision: 1, base_field_value: 'Alpha', draft_text: 'Recovered tiếng Việt 🌏', timestamp: new Date().toISOString() })); localStorage.setItem('omm.cleanShutdown', '1') }, fixture)
    await page.reload(); await page.getByRole('dialog', { name: 'Khôi phục dữ liệu' }).waitFor(); await page.getByRole('button', { name: mode, exact: true }).click(); await page.getByRole('dialog', { name: 'Khôi phục dữ liệu' }).waitFor({ state: 'hidden' })
    if (mode === 'Bỏ qua') assert.equal((await disk()).topics.find(t => t.id === 'branch-a').text, 'Alpha'); else { await page.waitForFunction(() => { const settings = JSON.parse(localStorage.getItem('omm.settings.v3')); const d = JSON.parse(localStorage.getItem('omm.project.' + settings.lastProjectId)); return d.topics.some(t => t.text === 'Recovered tiếng Việt 🌏') }); await page.locator('svg text').filter({ hasText: /Recovered/ }).first().waitFor() }
  })
  await check('image-drop-one-command-and-redo', async () => {
    await seed(); await select('Alpha')
    await page.locator('svg.touch-none').first().evaluate(svg => {
      const bytes = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/azoAAAAASUVORK5CYII='), c => c.charCodeAt(0))
      const dataTransfer = new DataTransfer(); dataTransfer.items.add(new File([bytes], 'pixel.png', { type: 'image/png' }))
      svg.parentElement.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }))
    })
    await page.locator('svg image').first().waitFor(); await save(); let d = await disk(); assert(d.assets.some(a => a.id === d.topics.find(t => t.id === 'branch-a').image.asset_id))
    await page.keyboard.press('Control+z'); await save(); assert.equal((await disk()).assets.length, 0)
    await page.keyboard.press('Control+y'); await save(); d = await disk(); assert(d.assets.some(a => a.id === d.topics.find(t => t.id === 'branch-a').image.asset_id))
  })
  for (const viewport of [{ width: 1440, height: 900 }, { width: 1024, height: 768 }]) await check('viewport-' + viewport.width, async () => {
    await page.setViewportSize(viewport); await seed(); await page.locator('button[title="Kiểu (Inspector)"]').click(); await page.keyboard.press('Control+0')
    for (const title of ['Nhập JSON/MD/OPML/TXT (Ctrl+I)', 'Xuất 7 định dạng (Ctrl+E)']) assert(await page.locator('button[title="' + title + '"]').evaluate(b => { const r = b.getBoundingClientRect(); return r.x >= 0 && r.right <= innerWidth && b.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)) }))
    await page.screenshot({ path: path.join(evidence, 'viewport-' + viewport.width + '.png') })
  })
  const metrics = []
  for (const n of [100, 1500]) await check('performance-' + n, async () => {
    await page.setViewportSize({ width: 1440, height: 900 }); await seed()
    const doc = structuredClone(fixture.a); doc.topics = [doc.topics[0]]; doc.crosslinks = []
    for (let i = 1; i < n; i++) doc.topics.push({ ...fixture.a.topics[1], id: 'perf-' + i, text: 'Node ' + i, notes: null, parent_id: i < 15 ? doc.central_topic_id : 'perf-' + (1 + i % 14), order: i })
    await page.evaluate(doc => { localStorage.setItem('omm.project.' + doc.project_id, JSON.stringify(doc)) }, doc)
    let start = Date.now(); await page.reload(); await page.waitForFunction(n => document.querySelectorAll('svg text').length >= n, n); const loadMs = Date.now() - start
    start = Date.now(); await page.getByTitle(/^Bố cục \(/).click(); await page.getByRole('button', { name: 'Radial', exact: true }).last().click(); await save()
    assert.equal((await disk()).topics.length, n); assert.equal((await disk()).layout.kind, 'radial'); metrics.push({ nodes: n, loadMs, layoutAndManualSaveMs: Date.now() - start })
    fs.writeFileSync(path.join(evidence, 'performance.json'), JSON.stringify(metrics, null, 2))
  })
  await check('reset-settings-failure-no-false-success', async () => {
    await seed(); await page.keyboard.press('Control+,'); const d = page.getByRole('dialog', { name: 'Cài đặt' }); await d.getByRole('button', { name: 'Mind Map', exact: true }).click(); await d.locator('select').first().selectOption('tree')
    await page.waitForFunction(() => JSON.parse(localStorage.getItem('omm.settings.v3')).defaultLayout === 'tree')
    await page.evaluate(() => { window.__qaSetItem = Storage.prototype.setItem; Storage.prototype.setItem = function(k, v) { if (k === 'omm.settings.v3') throw new DOMException('TEST_QUOTA', 'QuotaExceededError'); return window.__qaSetItem.call(this, k, v) } })
    try { await d.getByRole('button', { name: 'Khôi phục mặc định', exact: true }).click(); await page.getByText('Lỗi lưu cài đặt', { exact: true }).first().waitFor(); assert.equal(await page.getByText('Đã khôi phục mặc định', { exact: true }).count(), 0); assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('omm.settings.v3')).defaultLayout), 'tree') }
    finally { await page.evaluate(() => { Storage.prototype.setItem = window.__qaSetItem }) }
  })
  await check('no-runtime-errors', async () => assert.deepEqual(runtimeErrors, []))
  if (results.some(r => r.status === 'FAIL')) process.exitCode = 1
})().catch(e => { console.error(e); process.exitCode = 1 }).finally(async () => { await browser?.close() })
