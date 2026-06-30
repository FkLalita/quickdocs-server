const express = require('express')
const cors    = require('cors')
const { spawnSync } = require('child_process')
const fs   = require('fs')
const path = require('path')
const os   = require('os')

const app = express()
app.use(cors({ origin: '*' }))
app.use(express.json({ limit: '50mb' }))

function tmp(ext) {
  return path.join(os.tmpdir(), 'qd_' + Date.now() + '_' + Math.random().toString(36).slice(2) + ext)
}

const hasMuPDF = (function () {
  try {
    const r = spawnSync('which', ['mutool'])
    return r.status === 0
  } catch (e) { return false }
})()

const hasGS = (function () {
  try {
    const r = spawnSync('which', ['gs'])
    return r.status === 0
  } catch (e) { return false }
})()

console.log('Tools:', { hasMuPDF: hasMuPDF, hasGS: hasGS })

app.get('/', function (req, res) {
  res.json({ ok: true, tools: { hasMuPDF: hasMuPDF, hasGS: hasGS } })
})

// ── /page-data ──────────────────────────────────────────────────────────────
// Returns: { imageBase64, pageWidthPdf, pageHeightPdf, dpi, textBlocks }
app.post('/page-data', function (req, res) {
  const pdfBase64 = req.body.pdfBase64
  const pageIndex = req.body.pageIndex || 0
  const dpi       = req.body.dpi || 150

  if (!pdfBase64) {
    return res.status(400).json({ error: 'Missing pdfBase64' })
  }

  const inFile  = tmp('.pdf')
  const pngFile = tmp('.png')
  const jsFile  = tmp('.js')

  try {
    fs.writeFileSync(inFile, Buffer.from(pdfBase64, 'base64'))

    if (!hasMuPDF) {
      return res.json({ fallback: true, reason: 'mutool not installed' })
    }

    const pIdx = pageIndex + 1 // mutool draw is 1-indexed

    const drawResult = spawnSync('mutool', [
      'draw', '-r', String(dpi), '-o', pngFile, inFile, String(pIdx)
    ], { timeout: 30000 })

    if (drawResult.status !== 0 || !fs.existsSync(pngFile)) {
      throw new Error('mutool draw failed: ' + (drawResult.stderr ? drawResult.stderr.toString() : 'unknown'))
    }

    // Build the mutool JS script using string concatenation (no nested template literals)
    var lines = []
    lines.push('var doc = Document.openDocument(' + JSON.stringify(inFile) + ', "application/pdf");')
    lines.push('var page = doc.loadPage(' + pageIndex + ');')
    lines.push('var sText = page.toStructuredText("preserve-whitespace");')
    lines.push('print(sText.asJSON());')
    var script = lines.join('\n')

    fs.writeFileSync(jsFile, script)

    const textResult = spawnSync('mutool', ['run', jsFile], {
      timeout: 30000,
      encoding: 'utf8',
      maxBuffer: 50 * 1024 * 1024,
    })

    if (textResult.status !== 0) {
      throw new Error('text extraction failed: ' + (textResult.stderr || 'unknown'))
    }

    var structJson = JSON.parse(textResult.stdout)
    var scale = dpi / 72 // PDF points → image pixels

    var blocks = []
    var jsonBlocks = structJson.blocks || []
    for (var bi = 0; bi < jsonBlocks.length; bi++) {
      var block = jsonBlocks[bi]
      var jsonLines = block.lines || []
      for (var li = 0; li < jsonLines.length; li++) {
        var line = jsonLines[li]
        var spans = line.spans || line.chars || []
        var lineText = ''
        var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
        var fontSize = 12

        for (var si = 0; si < spans.length; si++) {
          var span = spans[si]
          var txt = span.text || span.c || ''
          lineText += txt
          var bbox = span.bbox
          if (bbox) {
            minX = Math.min(minX, bbox[0])
            minY = Math.min(minY, bbox[1])
            maxX = Math.max(maxX, bbox[2])
            maxY = Math.max(maxY, bbox[3])
          }
          if (span.size) fontSize = span.size
        }

        if (!lineText.trim() || minX === Infinity) continue

        blocks.push({
          text:     lineText,
          x:        Math.round(minX * scale),
          y:        Math.round(minY * scale),
          w:        Math.round((maxX - minX) * scale) + 4,
          h:        Math.round((maxY - minY) * scale) + 4,
          fontSize: Math.round(fontSize * scale),
          pdfBbox:  [minX, minY, maxX, maxY],
        })
      }
    }

    var imgBytes = fs.readFileSync(pngFile)

    res.json({
      imageBase64:   imgBytes.toString('base64'),
      pageWidthPdf:  structJson.bounds ? (structJson.bounds[2] - structJson.bounds[0]) : 595,
      pageHeightPdf: structJson.bounds ? (structJson.bounds[3] - structJson.bounds[1]) : 842,
      dpi:           dpi,
      textBlocks:    blocks,
    })

  } catch (e) {
    console.error('/page-data error:', e)
    res.status(500).json({ error: e.message })
  } finally {
    ;[inFile, pngFile, jsFile].forEach(function (f) {
      try { fs.unlinkSync(f) } catch (e) {}
    })
  }
})

// ── /edit-text ────────────────────────────────────────────────────────────────
app.post('/edit-text', function (req, res) {
  const pdfBase64 = req.body.pdfBase64
  const edits     = req.body.edits

  if (!pdfBase64 || !edits || !edits.length) {
    return res.status(400).json({ error: 'Missing pdfBase64 or edits' })
  }

  const inFile  = tmp('.pdf')
  const outFile = tmp('.pdf')
  const jsFile  = tmp('.js')

  try {
    fs.writeFileSync(inFile, Buffer.from(pdfBase64, 'base64'))

    if (!hasMuPDF) {
      return res.json({ fallback: true, reason: 'mutool not installed' })
    }

    // Build script via string concatenation — avoids nested template literal bugs
    var lines = []
    lines.push('var doc = Document.openDocument(' + JSON.stringify(inFile) + ', "application/pdf");')
    lines.push('var edits = ' + JSON.stringify(edits) + ';')
    lines.push('for (var i = 0; i < edits.length; i++) {')
    lines.push('  var e = edits[i];')
    lines.push('  var page = doc.loadPage(e.pageIndex);')
    lines.push('  var x0 = e.pdfBbox[0] - 1;')
    lines.push('  var y0 = e.pdfBbox[1] - 1;')
    lines.push('  var x1 = e.pdfBbox[2] + 2;')
    lines.push('  var y1 = e.pdfBbox[3] + 2;')
    lines.push('  var annot = page.createAnnotation("Redact");')
    lines.push('  annot.setRect([x0, y0, x1, y1]);')
    lines.push('  annot.update();')
    lines.push('  page.applyRedactions(1, 0);')
    lines.push('  var ta = page.createAnnotation("FreeText");')
    lines.push('  ta.setRect([x0, y0, x1, y1]);')
    lines.push('  ta.setContents(e.newText);')
    lines.push('  ta.setDefaultAppearance("Helv", e.fontSize || 12, [0, 0, 0]);')
    lines.push('  ta.update();')
    lines.push('}')
    lines.push('doc.save(' + JSON.stringify(outFile) + ', "garbage=compact,compress");')
    var script = lines.join('\n')

    fs.writeFileSync(jsFile, script)

    const result = spawnSync('mutool', ['run', jsFile], {
      timeout: 60000,
      encoding: 'utf8',
    })

    if (result.status !== 0) {
      console.error('mutool error:', result.stderr)
      return res.status(500).json({ error: result.stderr || 'mutool run failed', fallback: true })
    }

    if (!fs.existsSync(outFile)) {
      return res.status(500).json({ error: 'mutool produced no output' })
    }

    const outBytes = fs.readFileSync(outFile)
    res.json({ pdf: outBytes.toString('base64') })

  } catch (e) {
    console.error('/edit-text error:', e)
    res.status(500).json({ error: e.message })
  } finally {
    ;[inFile, outFile, jsFile].forEach(function (f) {
      try { fs.unlinkSync(f) } catch (e) {}
    })
  }
})

// ── /compress ─────────────────────────────────────────────────────────────────
app.post('/compress', function (req, res) {
  const pdfBase64 = req.body.pdfBase64
  const quality   = req.body.quality

  const inFile  = tmp('.pdf')
  const outFile = tmp('.pdf')

  try {
    fs.writeFileSync(inFile, Buffer.from(pdfBase64, 'base64'))

    if (hasGS) {
      const preset = quality || 'ebook'
      const r = spawnSync('gs', [
        '-sDEVICE=pdfwrite', '-dCompatibilityLevel=1.4',
        '-dPDFSETTINGS=/' + preset,
        '-dNOPAUSE', '-dQUIET', '-dBATCH',
        '-sOutputFile=' + outFile, inFile,
      ], { timeout: 60000 })
      if (r.status !== 0) throw new Error(r.stderr || 'gs failed')
    } else if (hasMuPDF) {
      const r = spawnSync('mutool', ['clean', '-gggg', '-z', inFile, outFile], { timeout: 30000 })
      if (r.status !== 0) throw new Error(r.stderr || 'mutool clean failed')
    } else {
      return res.json({ fallback: true })
    }

    const outBytes = fs.readFileSync(outFile)
    res.json({ pdf: outBytes.toString('base64') })

  } catch (e) {
    res.status(500).json({ error: e.message })
  } finally {
    try { fs.unlinkSync(inFile) } catch (e) {}
    try { fs.unlinkSync(outFile) } catch (e) {}
  }
})

const PORT = process.env.PORT || 10000
app.listen(PORT, '0.0.0.0', function () {
  console.log('QuickDocs server listening on port ' + PORT)
})
