'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const esbuild = require('esbuild')
const ExcelJS = require('exceljs')

const srcPath = path.join(__dirname, 'splitByManager.js')
const { code } = esbuild.transformSync(fs.readFileSync(srcPath, 'utf8'), {
  format: 'cjs',
  loader: 'js',
})
const mod = { exports: {} }
new Function('module', 'exports', 'require', '__filename', '__dirname', code)(
  mod,
  mod.exports,
  require,
  srcPath,
  __dirname
)
const JSZip = require('jszip')
const { splitByManager, splitByManagerToWorkbooks, sanitizeSheetName, sanitizeTableName, sanitizeFileName } = mod.exports

function tableModel(ws) {
  const tables = typeof ws.getTables === 'function' ? ws.getTables() : Object.values(ws.tables || {})
  const item = tables[0] && (Array.isArray(tables[0]) ? tables[0][0] : tables[0])
  return item && (item.model || item)
}

function dataBar(ws) {
  const cfs = ws.conditionalFormattings || []
  for (const cf of cfs) {
    const rule = (cf.rules || []).find((r) => r.type === 'dataBar')
    if (rule) return { ref: cf.ref, rule }
  }
  return null
}

async function reload(wb) {
  const buf = await wb.xlsx.writeBuffer()
  const next = new ExcelJS.Workbook()
  await next.xlsx.load(buf)
  return next
}

function accent4FromXml(xml) {
  const m = /<a:accent4>([\s\S]*?)<\/a:accent4>/.exec(xml || '')
  const srgb = m && /srgbClr val="([^"]+)"/.exec(m[1])
  return srgb && srgb[1]
}

async function themeXmlFromBuffer(buf) {
  const zip = await JSZip.loadAsync(buf)
  const f = zip.file('xl/theme/theme1.xml')
  return f ? f.async('string') : ''
}

async function applyAccent4Theme(wb, accent4) {
  const xml = await themeXmlFromBuffer(await wb.xlsx.writeBuffer())
  const patched = xml.replace(
    /<a:accent4>\s*<a:srgbClr val="[^"]+"\s*\/>\s*<\/a:accent4>/,
    `<a:accent4><a:srgbClr val="${accent4}"/></a:accent4>`
  )
  assert.notEqual(patched, xml, '应能替换 accent4')
  wb._themes = { theme1: patched }
}

async function buildSource() {
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('源表')
  ws.columns = [{ width: 12 }, { width: 14 }, { width: 10 }, { width: 10 }]
  ws.getRow(1).values = [undefined, '销售经理', '客户', '金额', '系数']
  const rows = [
    ['张三', 'A医院', 10, 2],
    ['李四', 'B医院', 20, 3],
    ['张三', 'C医院', 80, 2],
    ['李四', 'D医院', 5, 4],
    ['张三', 'E医院', 40, 1],
  ]
  ws.views = [{ state: 'frozen', xSplit: 0, ySplit: 1, topLeftCell: 'A2' }]
  ws.addTable({
    name: '销售表',
    ref: 'A1',
    headerRow: true,
    totalsRow: false,
    style: {
      theme: 'TableStyleMedium9',
      showRowStripes: true,
      showColumnStripes: false,
      showFirstColumn: false,
      showLastColumn: true,
    },
    columns: [
      { name: '销售经理', filterButton: true },
      { name: '客户', filterButton: true },
      { name: '金额', filterButton: true },
      { name: '系数', filterButton: false },
    ],
    rows,
  })
  rows.forEach((_, i) => {
    ws.getRow(i + 2).getCell(4).value = { formula: `C${i + 2}*2` }
  })
  ws.addConditionalFormatting({
    ref: 'C2:C6',
    rules: [{
      type: 'dataBar',
      priority: 1,
      gradient: true,
      cfvo: [{ type: 'min' }, { type: 'max' }],
      color: { argb: 'FF638EC6' },
    }],
  })
  return wb
}

async function run() {
  assert.equal(sanitizeSheetName('a/b', new Set()), 'a_b')
  const usedTables = new Set()
  const t1 = sanitizeTableName('销售表_张三', usedTables)
  const t2 = sanitizeTableName('销售表_张三', usedTables)
  assert.equal(t1, '销售表_张三')
  assert.equal(t2, '销售表_张三_2')
  assert.ok(sanitizeTableName('C', new Set()).startsWith('T_'))

  const srcWb = await buildSource()
  const { groups } = splitByManager(ExcelJS, srcWb)
  assert.deepEqual(groups.map((g) => g.name), ['张三', '李四'])
  assert.equal(groups[0].count, 3)
  assert.equal(groups[1].count, 2)
  assert.equal(srcWb.worksheets[0].name, '源表')

  const out = await reload(srcWb)
  assert.equal(out.worksheets.length, 3)
  assert.equal(out.worksheets[0].name, '源表')

  const srcTable = tableModel(out.worksheets[0])
  assert.ok(srcTable, '原表应保留 Table')
  assert.equal(srcTable.name, '销售表')
  assert.equal(srcTable.style.showRowStripes, true)

  const zhang = out.worksheets.find((w) => w.name === '张三')
  const li = out.worksheets.find((w) => w.name === '李四')
  assert.ok(zhang && li)

  const zt = tableModel(zhang)
  const lt = tableModel(li)
  assert.ok(zt, '张三 sheet 应有 Table')
  assert.ok(lt, '李四 sheet 应有 Table')
  assert.equal(zt.style.theme, 'TableStyleMedium9')
  assert.equal(zt.style.showRowStripes, true)
  assert.equal(zt.style.showLastColumn, true)
  assert.equal(lt.style.showRowStripes, true)
  assert.equal(zt.tableRef, 'A1:D4')
  assert.equal(lt.tableRef, 'A1:D3')
  assert.notEqual(zt.name, lt.name)
  assert.notEqual(zt.name, '销售表')
  assert.equal(new Set([srcTable.name, zt.name, lt.name]).size, 3)

  assert.equal(zhang.getCell('A2').value, '张三')
  assert.equal(zhang.getCell('A3').value, '张三')
  assert.equal(zhang.getCell('A4').value, '张三')
  assert.equal(li.getCell('A2').value, '李四')
  assert.equal(zhang.getCell('D3').formula, 'C3*2')

  const zb = dataBar(zhang)
  const lb = dataBar(li)
  assert.ok(zb, '张三 sheet 应有数据条')
  assert.ok(lb, '李四 sheet 应有数据条')
  assert.equal(zb.ref, 'C2:C4')
  assert.equal(lb.ref, 'C2:C3')
  assert.equal(zb.rule.color && zb.rule.color.argb, 'FF638EC6')
  assert.equal(zhang.views[0].state, 'frozen')
  assert.equal(zhang.views[0].ySplit, 1)

  const srcBar = dataBar(out.worksheets[0])
  assert.ok(srcBar)
  assert.equal(srcBar.ref, 'C2:C6')

  // 模拟真实文件：先 round-trip 再拆分（Table 只有 tableRef，dataBar 无 gradient）
  const loaded = await reload(await buildSource())
  const before = loaded.worksheets[0]
  assert.equal(tableModel(before).ref, undefined)
  assert.ok(tableModel(before).tableRef)
  const { groups: loadedGroups } = splitByManager(ExcelJS, loaded)
  assert.equal(loadedGroups.length, 2)
  const reloaded = await reload(loaded)
  const z2 = reloaded.worksheets.find((w) => w.name === '张三')
  const t2m = tableModel(z2)
  assert.equal(t2m.style.showRowStripes, true)
  assert.equal(t2m.tableRef, 'A1:D4')
  const b2 = dataBar(z2)
  assert.ok(b2)
  assert.equal(b2.ref, 'C2:C4')
  assert.equal(z2.getCell('B3').value, 'C医院')
  assert.equal(z2.getCell('D2').formula, 'C2*2')

  assert.equal(sanitizeFileName('张三/李四:A', new Set()), '张三_李四_A')
  const usedFiles = new Set()
  assert.equal(sanitizeFileName('a/b', usedFiles), 'a_b')
  assert.equal(sanitizeFileName('a_b', usedFiles), 'a_b(2)')
  assert.equal(sanitizeFileName('  ', new Set()), '空白')

  const srcWb2 = await buildSource()
  splitByManager(ExcelJS, srcWb2)
  const srcWb3 = await buildSource()
  const { groups: wbGroups, files } = splitByManagerToWorkbooks(ExcelJS, srcWb3)
  assert.deepEqual(wbGroups.map((g) => g.name), ['张三', '李四'])
  assert.equal(files.length, 2)
  assert.equal(files[0].fileName, '张三.xlsx')
  assert.equal(files[1].fileName, '李四.xlsx')
  assert.equal(srcWb3.worksheets.length, 1, '按工作簿拆分不应改写原工作簿')

  for (const file of files) {
    assert.equal(file.workbook.worksheets.length, 1)
    const sheetFromMulti = srcWb2.worksheets.find((w) => w.name === file.sheetName)
    assert.ok(sheetFromMulti, `多工作表结果应有 ${file.sheetName}`)
    const ws = file.workbook.worksheets[0]
    assert.equal(ws.name, file.sheetName)
    assert.equal(ws.columnCount, sheetFromMulti.columnCount)
    assert.equal(ws.getColumn(1).width, sheetFromMulti.getColumn(1).width)
    assert.equal(ws.views[0].state, 'frozen')
    assert.equal(ws.views[0].ySplit, 1)

    const last = Math.max(ws.actualRowCount, sheetFromMulti.actualRowCount)
    for (let r = 1; r <= last; r++) {
      for (let c = 1; c <= ws.columnCount; c++) {
        const a = ws.getRow(r).getCell(c)
        const b = sheetFromMulti.getRow(r).getCell(c)
        assert.equal(a.value && a.value.formula ? a.value.formula : a.value, b.value && b.value.formula ? b.value.formula : b.value, `${file.sheetName} ${a.address}`)
      }
    }

    const tFile = tableModel(ws)
    const tSheet = tableModel(sheetFromMulti)
    assert.ok(tFile, `${file.sheetName} 工作簿应有 Table`)
    assert.equal(tFile.style.theme, tSheet.style.theme)
    assert.equal(tFile.style.showRowStripes, true)
    assert.equal(tFile.tableRef, tSheet.tableRef)

    const barFile = dataBar(ws)
    const barSheet = dataBar(sheetFromMulti)
    assert.ok(barFile, `${file.sheetName} 工作簿应有数据条`)
    assert.equal(barFile.ref, barSheet.ref)
    assert.equal(barFile.rule.color && barFile.rule.color.argb, barSheet.rule.color && barSheet.rule.color.argb)
  }

  const zip = new JSZip()
  for (const file of files) {
    zip.file(file.fileName, await file.workbook.xlsx.writeBuffer())
  }
  const zipBuf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
  const unpacked = await JSZip.loadAsync(zipBuf)
  assert.ok(unpacked.file('张三.xlsx'), '压缩包应含 张三.xlsx')
  assert.ok(unpacked.file('李四.xlsx'), '压缩包应含 李四.xlsx')
  assert.equal(Object.keys(unpacked.files).filter((n) => !unpacked.files[n].dir).length, 2)

  const zhangBuf = await unpacked.file('张三.xlsx').async('nodebuffer')
  const zhangLoaded = new ExcelJS.Workbook()
  await zhangLoaded.xlsx.load(zhangBuf)
  assert.equal(zhangLoaded.worksheets.length, 1)
  const zhangWs = zhangLoaded.worksheets[0]
  assert.equal(zhangWs.name, '张三')
  assert.equal(zhangWs.getCell('A2').value, '张三')
  assert.equal(zhangWs.getCell('A3').value, '张三')
  assert.equal(zhangWs.getCell('A4').value, '张三')
  assert.equal(zhangWs.getCell('B3').value, 'C医院')
  assert.notEqual(zhangWs.getCell('A2').value, '李四')
  const zt2 = tableModel(zhangWs)
  assert.ok(zt2)
  assert.equal(zt2.style.showRowStripes, true)
  assert.equal(zt2.tableRef, 'A1:D4')
  const zb2 = dataBar(zhangWs)
  assert.ok(zb2)
  assert.equal(zb2.ref, 'C2:C4')
  assert.equal(zhangWs.getCell('D2').formula, 'C2*2')

  const liBuf = await unpacked.file('李四.xlsx').async('nodebuffer')
  const liLoaded = new ExcelJS.Workbook()
  await liLoaded.xlsx.load(liBuf)
  assert.equal(liLoaded.worksheets[0].getCell('A2').value, '李四')
  assert.equal(liLoaded.worksheets[0].getCell('A3').value, '李四')
  assert.equal(tableModel(liLoaded.worksheets[0]).tableRef, 'A1:D3')
  assert.equal(dataBar(liLoaded.worksheets[0]).ref, 'C2:C3')

  const themeSrc = await buildSource()
  themeSrc.worksheets[0].getCell('C2').fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { theme: 7, tint: 0.7999816888943144 },
  }
  await applyAccent4Theme(themeSrc, 'FFC000')
  assert.equal(accent4FromXml(await themeXmlFromBuffer(await themeSrc.xlsx.writeBuffer())), 'FFC000')

  const themeSrcSheets = await reload(themeSrc)
  const { groups: themeSheetGroups } = splitByManager(ExcelJS, themeSrcSheets)
  assert.equal(themeSheetGroups.length, 2)
  const sheetBuf = await themeSrcSheets.xlsx.writeBuffer()
  assert.equal(accent4FromXml(await themeXmlFromBuffer(sheetBuf)), 'FFC000', '按工作表拆分应保留源主题')
  const sheetReloaded = new ExcelJS.Workbook()
  await sheetReloaded.xlsx.load(sheetBuf)
  const zhangSheetFill = sheetReloaded.worksheets.find((w) => w.name === '张三').getCell('C2').fill
  assert.equal(zhangSheetFill.fgColor.theme, 7)
  assert.ok(Math.abs(zhangSheetFill.fgColor.tint - 0.7999816888943144) < 1e-9)

  const themeSrcWb = await reload(themeSrc)
  const { files: themedFiles } = splitByManagerToWorkbooks(ExcelJS, themeSrcWb)
  assert.equal(themedFiles.length, 2)
  for (const file of themedFiles) {
    const buf = await file.workbook.xlsx.writeBuffer()
    assert.equal(accent4FromXml(await themeXmlFromBuffer(buf)), 'FFC000', `${file.fileName} 应使用源主题 accent4`)
    const loaded = new ExcelJS.Workbook()
    await loaded.xlsx.load(buf)
    const fill = loaded.worksheets[0].getCell('C2').fill
    if (file.name === '张三') {
      assert.equal(fill.fgColor.theme, 7)
      assert.ok(Math.abs(fill.fgColor.tint - 0.7999816888943144) < 1e-9)
    }
  }

  const outDir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'split-by-manager-'))
  const zipPath = path.join(outDir, '样例_按销售经理拆分工作簿.zip')
  fs.writeFileSync(zipPath, zipBuf)
  const sheetPath = path.join(outDir, '样例_按销售经理拆分.xlsx')
  fs.writeFileSync(sheetPath, Buffer.from(await srcWb2.xlsx.writeBuffer()))
  console.log('wrote artifacts', zipPath, sheetPath)

  console.log('splitByManager tests passed')
}

run().catch((err) => {
  console.error(err)
  process.exit(1)
})
