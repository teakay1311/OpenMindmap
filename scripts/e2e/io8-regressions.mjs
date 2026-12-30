/* Isolated QA only. UI drives upload/download/commit; hooks seed fixtures and observe state. */
import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
const { chromium } = await import(pathToFileURL(path.join(process.env.OMM_PLAYWRIGHT_MODULE, 'index.mjs')).href)
const origin = process.env.OMM_TEST_URL, out = process.env.OMM_TEST_EVIDENCE
assert(origin && out); fs.mkdirSync(out, { recursive: true })
const fixture = JSON.parse(fs.readFileSync(new URL('../../tests/fixtures/verified-projects.json', import.meta.url)))
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true })
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, acceptDownloads: true })
await context.addInitScript(() => { window.__OMM_NATIVE_MACOS__ = { testHarness: true } })
const page = await context.newPage(), results = [], errors = []
page.setDefaultTimeout(10000); page.on('pageerror', error => errors.push(error.message))
const state = () => page.evaluate(() => structuredClone(window.__ommUseApp.getState().doc))
const disk = () => page.evaluate(() => Object.fromEntries(Object.entries(localStorage)))
const projection = (doc, md = false) => {
  const children = parent => doc.topics.filter(t => t.parent_id === parent).sort((a, b) => a.order - b.order)
  const walk = t => ({ text: t.text, ...(md ? { checked: t.checkbox ?? null, notes: t.notes || null } : {}), children: children(t.id).map(walk) })
  const roots = children(null).sort((a, b) => Number(b.id === doc.central_topic_id) - Number(a.id === doc.central_topic_id))
  return roots.map(walk)
}
async function seed(patch = {}) {
  await page.goto(origin)
  await page.waitForFunction(() => window.__ommUseApp?.getState().hydrated)
  await page.evaluate(({ f, patch }) => {
    localStorage.clear(); const d = { ...f.a, ...patch }
    localStorage.setItem('omm.project.' + d.project_id, JSON.stringify(d))
    localStorage.setItem('omm.registry.v3', JSON.stringify(f.registry.filter(m => m.id === d.project_id)))
    localStorage.setItem('omm.settings.v3', JSON.stringify({ ...f.settings, lastProjectId: d.project_id, autosaveEnabled: false }))
    localStorage.setItem('omm.cleanShutdown', '1')
  }, { f: fixture, patch })
  await page.reload(); await page.waitForFunction(() => window.__ommUseApp?.getState().doc && window.__ommIO)
}
async function upload(name, text) {
  await page.keyboard.press('Control+i')
  const dialog = page.getByRole('dialog', { name: 'Nhập dự án', exact: true }); await dialog.waitFor()
  await dialog.locator('input[type=file]').setInputFiles({ name, mimeType: 'text/plain', buffer: Buffer.from(text) })
  return dialog
}
async function create(name, text, projectName) {
  const dialog = await upload(name, text)
  await dialog.getByRole('textbox', { name: 'Tên dự án', exact: true }).fill(projectName)
  const preview = await dialog.innerText()
  await dialog.getByRole('button', { name: 'Tạo dự án', exact: true }).click(); await dialog.waitFor({ state: 'hidden' })
  assert.equal((await state()).name, projectName); return preview
}
async function output(format, name) {
  await page.keyboard.press('Control+e'); const d = page.getByRole('dialog', { name: 'Xuất tệp', exact: true }); await d.waitFor()
  await d.locator('select').first().selectOption(format); const disclosure = await d.innerText()
  const waiting = page.waitForEvent('download'); await d.getByRole('button', { name: 'Xuất file', exact: true }).click()
  const file = path.join(out, name + '.' + format); await (await waiting).saveAs(file)
  return { text: fs.readFileSync(file, 'utf8'), disclosure, file }
}
async function check(name, fn) {
  if (process.env.OMM_CASE && name !== process.env.OMM_CASE) return
  try { const proof = await fn(); results.push({ name, status: 'PASS', proof }); console.log('PASS', name) }
  catch (error) { results.push({ name, status: 'FAIL', error: error.stack }); console.log('FAIL', name, error.message) }
  await page.screenshot({ path: path.join(out, name + '.png') })
  fs.writeFileSync(path.join(out, 'results.json'), JSON.stringify({ origin, results, errors }, null, 2))
}
try {
  await check('IO-TXT-BUG01-BUG06', async () => {
    const d = structuredClone(fixture.a); d.topics[0].text = '    Root tiếng Việt  '; d.topics.find(t => t.id === 'branch-a').text = ''
    await seed(d); const before = await state(), storage = await disk(), file = await output('txt', 'empty-spaces')
    assert.equal((await disk())['omm.project.' + d.project_id], storage['omm.project.' + d.project_id])
    const preview = await create('roundtrip.txt', file.text, 'TXT QA'); const after = await state()
    assert.deepEqual(projection(after), projection(before)); assert.equal(after.topics.length, before.topics.length)
    await page.reload(); await page.waitForFunction(() => window.__ommUseApp?.getState().doc?.name === 'TXT QA')
    assert.deepEqual(await state(), after)
    return { before, after, preview, file }
  })
  await check('IO-MD-BUG02-BUG03', async () => {
    const d = structuredClone(fixture.a); d.topics[0].checkbox = true
    Object.assign(d.topics.find(t => t.id === 'branch-a'), { text: '[x] Việc\u2028còn\u2029chờ', checkbox: null,
      notes: '<!-- mindmap-note:start topic-path="0" -->\n literal note \n<!-- mindmap-note:end -->' })
    Object.assign(d.topics.find(t => t.id === 'branch-b'), { text: '', parent_id: null, role: 'floating', checkbox: false, notes: 'Floating note\n' })
    await seed(d); const before = await state(), storage = await disk(), file = await output('md', 'literal-root-checkbox')
    assert.equal((await disk())['omm.project.' + d.project_id], storage['omm.project.' + d.project_id])
    assert(file.disclosure.includes('URL') && file.disclosure.includes('đánh số'))
    const preview = await create('roundtrip.md', file.text, 'MD QA'); const after = await state()
    assert.deepEqual(projection(after, true), projection(before, true)); assert(preview.includes('icon'))
    return { before, after, preview, file }
  })
  await check('IO-JSON-BUG05-linked', async () => {
    await seed(); const before = await state(), storage = await disk(), file = await output('json', 'equivalent')
    const d = await upload('same.json', file.text)
    await d.getByRole('radio', { name: 'Mở (giữ project_id)', exact: true }).check()
    const button = d.getByRole('button', { name: 'Mở dự án', exact: true }); assert(await button.isEnabled())
    await button.click(); await d.waitFor({ state: 'hidden' }); assert.deepEqual(await state(), before)
    assert.equal((await disk())['omm.project.' + before.project_id], storage['omm.project.' + before.project_id])
    const changed = JSON.parse(file.text); changed.topics[1].text += ' changed'
    const collision = await upload('changed.json', JSON.stringify(changed))
    await collision.getByRole('radio', { name: 'Mở (giữ project_id)', exact: true }).check()
    assert(await collision.getByRole('button', { name: 'Mở dự án', exact: true }).isDisabled())
    assert((await collision.innerText()).includes('khác nội dung')); await collision.getByRole('button', { name: 'Hủy', exact: true }).click()
    await create('remap.json', file.text, 'Remap QA'); const remap = await state()
    assert.notEqual(remap.project_id, before.project_id); assert.deepEqual(projection(remap, true), projection(before, true))
    for (const key of ['assets', 'drawings']) assert.deepEqual(remap[key], before[key])
    assert.equal(remap.crosslinks.length, before.crosslinks.length)
    for (const link of remap.crosslinks) { assert(remap.topics.some(t => t.id === link.source)); assert(remap.topics.some(t => t.id === link.target)) }
    assert.equal((await disk())['omm.project.' + before.project_id], storage['omm.project.' + before.project_id])
    return { before, remap, sourceRawUnchanged: true }
  })
  await check('IO-VALIDATION-BUG04-BUG07', async () => {
    await seed(); await page.waitForFunction(() => localStorage.getItem('omm.session.' + window.__ommUseApp.getState().doc.project_id) !== null)
    const before = await state(), storage = await disk(), proofs = []
    for (const variant of ['overflow', 'bounds', 'spoofed-policy']) {
      const d = structuredClone(fixture.a); d.layout.kind = 'radial'; let raw
      if (variant === 'overflow') raw = JSON.stringify(d).replace('"start_angle_deg":-90', '"start_angle_deg":1e309')
      else { d.topics[0].style.text = { font_size_pt: -10 }; d.validationSource = 'stored-compatible'; raw = JSON.stringify(d) }
      const dialog = await upload(variant + '.json', raw)
      await dialog.getByRole('button', { name: 'Thử tệp khác', exact: true }).waitFor()
      assert(await dialog.getByRole('button', { name: 'Tạo dự án', exact: true }).isDisabled())
      proofs.push({ variant, text: await dialog.innerText() }); await dialog.getByRole('button', { name: 'Hủy', exact: true }).click()
      assert.deepEqual(await disk(), storage); assert.deepEqual(await state(), before)
    }
    const valid = structuredClone(fixture.a); valid.layout.branch_gap = 0; valid.layout.start_angle_deg = -450
    await create('valid.json', JSON.stringify(valid), 'Valid bounds'); assert.equal((await state()).layout.branch_gap, 0)
    // A new file must not retain the policy of an earlier legacy preview.
    const legacy = { ...structuredClone(fixture.a), schema_version: 2 }; legacy.topics[0].style.text = { font_size_pt: -10 }
    await create('legacy.json', JSON.stringify(legacy), 'Legacy QA'); assert.equal((await state()).topics[0].style.text.font_size_pt, -10)
    const dialog = await upload('strict-again.json', JSON.stringify({ ...legacy, schema_version: 3 }))
    await dialog.getByRole('button', { name: 'Thử tệp khác', exact: true }).waitFor(); await dialog.getByRole('button', { name: 'Hủy', exact: true }).click()
    return { proofs, validAndLegacyCommits: true, strictPolicyReset: true }
  })
  await check('IO-OPML-BUG08', async () => {
    await seed(); const before = await state(), file = await output('opml', 'metadata')
    for (const word of ['ngày', 'icon', 'đánh số']) assert(file.disclosure.includes(word))
    const preview = await create('metadata.opml', file.text, 'OPML QA'); const after = await state()
    assert.deepEqual(projection(after, true), projection(before, true)); assert(preview.includes('đánh số'))
    return { preview, file, before, after }
  })
  assert.equal(errors.length, 0); assert(results.length > 0 && results.every(r => r.status === 'PASS'))
} finally { await browser.close() }
