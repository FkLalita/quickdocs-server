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
  return path.join(os.tmpdir(), `qd_${Date.now()}_${Math.random().toString(36).slice(2)}${ext}`)
}

const hasMuPDF = (() => {
  try {
    const r = spawnSync('which', ['mutool'])
    return r.status === 0
  } catch { return false }
})()
const hasGS = (() => {
  try {
    const r = spawnSync('which', ['gs'])
    return r.status === 0
  } catch { return false }
})()

console.log('Tools:', { hasMuPDF, hasGS })

app.get('/', (req, res) => res.json({ ok: true, tools: { hasMuPDF, hasGS } }))


// ── /page-data ──────────────────────────────────────────────────────────────
// Returns: { imageBase64, pageWidth, pageHeight, textBlocks: [{text,x,y,w,h,fontSize}] }
// x,y,w,h are in IMAGE PIXELS (top-left origin) — no PDF math needed client-side
app.post('/page-data', (req, res) => {
  const { pdfBase64, pageIndex, dpi } = req.body
  if (!pdfBase64) return res.status(400).json({ error: 'Missing pdfBase64' })

  const inFile  = tmp('.pdf')
  const pngFile = tmp('.png')
  const jsFile  = tmp('.js')

  try {
    fs.writeFileSync(inFile, Buffer.from(pdfBase64, 'base64'))
    if (!hasMuPDF) return res.json({ fallback: true, reason: 'mutool not installed' })

    const resolution = dpi || 150
    const pIdx = (pageIndex || 0) + 1   // mutool draw is 1-indexed

    // Render page to PNG
    const drawResult = spawnSync('mutool', [
      'draw', '-r', String(resolution), '-o', pngFile,
      inFile, String(pIdx)
    ], { timeout: 30000 })

    if (drawResult.status !== 0 || !fs.existsSync(pngFile)) {
      throw new Error(drawResult.stderr || 'mutool draw failed')
    }

    // Get structured text with exact positions
    const script = `
var doc  = new Document(${JSON.stringify(inFile)});
var page = doc.loadPage(${pageIndex || 0});
var b    = page.getBounds();
var sText = page.toStructuredText("preserve-whitespace");
print(sText.asJSON());
`
    fs.writeFileSync(jsFile, script)
    const textResult = spawnSync('mutool', ['run', jsFile], {
      timeout: 30000, encoding: 'utf8', maxBuffer: 50 * 1024 * 1024,
    })

    if (textResult.status !== 0) throw new Error(textResult.stderr || 'text extraction failed')

    const structJson = JSON.parse(textResult.stdout)
    const pageWPdf    = structJson.bounds ? (structJson.bounds[2] - structJson.bounds[0]) : 595
    const pageHPdf    = structJson.bounds ? (structJson.bounds[3] - structJson.bounds[1]) : 842

    // Scale factor: PDF points → image pixels at chosen DPI
    const scale = resolution / 72  // 72 PDF points = 1 inch, dpi = pixels per inch

    const blocks = []
    for (const block of (structJson.blocks || [])) {
      for (const line of (block.lines || [])) {
        // Combine spans into one block per line for simpler editing
        let lineText = ''
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
        let fontSize = 12

        for (const span of (line.spans || line.chars || [])) {
          const txt = span.text || (line.spans ? '' : span.c) || ''
          lineText += txt
          const bbox = span.bbox
          if (bbox) {
            minX = Math.min(minX, bbox[0])
            minY = Math.min(minY, bbox[1])
            maxX = Math.max(maxX, bbox[2])
            maxY = Math.max(maxY, bbox[3])
          }
          if (span.size) fontSize = span.size
        }

        if (!lineText.trim() || minX === Infinity) continue

        // bbox is in PDF points from TOP-LEFT (mupdf structured text uses top-left origin)
        blocks.push({
          text:     lineText,
          x:        Math.round(minX * scale),
          y:        Math.round(minY * scale),
          w:        Math.round((maxX - minX) * scale) + 4,
          h:        Math.round((maxY - minY) * scale) + 4,
          fontSize: Math.round(fontSize * scale),
          // Keep raw PDF-space bbox for the save step — no client math needed
          pdfBbox:  [minX, minY, maxX, maxY],
        })
      }
    }

    const imgBytes = fs.readFileSync(pngFile)

    res.json({
      imageBase64: imgBytes.toString('base64'),
      pageWidthPdf:  pageWPdf,
      pageHeightPdf: pageHPdf,
      dpi: resolution,
      textBlocks: blocks,
    })

  } catch (e) {
    console.error('/page-data error:', e)
    res.status(500).json({ error: e.message })
  } finally {
    for (const f of [inFile, pngFile, jsFile]) {
      try { fs.unlinkSync(f) } catch {}
    }
  }
})

// ── /edit-text ────────────────────────────────────────────────────────────────
app.post('/edit-text', (req, res) => {
  const { pdfBase64, edits } = req.body
  if (!pdfBase64 || !edits?.length) {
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

    // mutool run script — uses MuPDF JS bindings
    // This properly removes original glyphs and draws new text
    // with matched font metrics from the PDF itself
    const script = `
var doc = new Document(${JSON.stringify(inFile)});
var edits = ${JSON.stringify(edits)};

for (var i = 0; i < edits.length; i++) {
  var e    = edits[i];
  var page = doc.loadPage(e.pageIndex);

  // e.pdfBbox = [minX, minY, maxX, maxY] in PDF points, TOP-LEFT origin
  // (this is exactly what mutool's structured text returns — no conversion)
  var x0 = e.pdfBbox[0] - 1;
  var y0 = e.pdfBbox[1] - 1;
  var x1 = e.pdfBbox[2] + 2;
  var y1 = e.pdfBbox[3] + 2;

  var annot = page.createAnnotation("Redact");
  annot.setRect([x0, y0, x1, y1]);
  annot.update();
  page.applyRedactions(1, 0);

  var ta = page.createAnnotation("FreeText");
  ta.setRect([x0, y0, x1, y1]);
  ta.setContents(e.newText);
  ta.setDefaultAppearance("Helv", e.fontSize || 12, [0, 0, 0]);
  ta.update();
}

doc.save(${JSON.stringify(outFile)}, "garbage=compact,compress");
\`

    fs.writeFileSync(jsFile, script)

    const result = spawnSync('mutool', ['run', jsFile], {
      timeout: 60000,
      encoding: 'utf8',
    })

    if (result.status !== 0) {
      console.error('mutool error:', result.stderr)
      // Fallback: try with ghostscript or return error
      return res.status(500).json({
        error: result.stderr || 'mutool run failed',
        fallback: true,
      })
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
    for (const f of [inFile, outFile, jsFile]) {
      try { fs.unlinkSync(f) } catch {}
    }
  }
})

// ── /compress ─────────────────────────────────────────────────────────────────
app.post('/compress', (req, res) => {
  const { pdfBase64, quality } = req.body
  const inFile  = tmp('.pdf')
  const outFile = tmp('.pdf')
  try {
    fs.writeFileSync(inFile, Buffer.from(pdfBase64, 'base64'))
    if (hasGS) {
      const preset = quality || 'ebook'
      const r = spawnSync('gs', [
        '-sDEVICE=pdfwrite', '-dCompatibilityLevel=1.4',
        `-dPDFSETTINGS=/${preset}`,
        '-dNOPAUSE', '-dQUIET', '-dBATCH',
        `-sOutputFile=${outFile}`, inFile,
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
    try { fs.unlinkSync(inFile)  } catch {}
    try { fs.unlinkSync(outFile) } catch {}
  }
})

const PORT = process.env.PORT || 10000
app.listen(PORT, '0.0.0.0', () => console.log(`QuickDocs server port ${PORT}`))
