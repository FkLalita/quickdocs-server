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
  try { spawnSync('mutool', ['--version']); return true } catch { return false }
})()
const hasGS = (() => {
  try { spawnSync('gs', ['--version']); return true } catch { return false }
})()

console.log('Tools:', { hasMuPDF, hasGS })

app.get('/', (req, res) => res.json({ ok: true, tools: { hasMuPDF, hasGS } }))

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
  var b    = page.getBounds();
  var pageH = b[3] - b[1];

  // Convert from PDF.js coords (pdfX, pdfBaseline from bottom)
  // to MuPDF rect [x0, y0, x1, y1] where y0 is from top
  var x0 = e.pdfX - 1;
  var x1 = e.pdfX + e.pdfWidth + 4;
  // pdfBaseline is from bottom in PDF space
  // MuPDF y is from top: topY = pageH - pdfBaseline
  var baselineFromTop = pageH - e.pdfBaseline;
  var y0 = baselineFromTop - e.pdfFontSize * 1.1;  // above baseline (ascenders)
  var y1 = baselineFromTop + e.pdfFontSize * 0.3;  // below baseline (descenders)

  // Redact removes original text glyphs completely
  var annot = page.createAnnotation("Redact");
  annot.setRect([x0, y0, x1, y1]);
  annot.update();

  // Apply redaction — this ACTUALLY removes the glyphs from the PDF stream
  page.applyRedactions(1, mupdf.PDFPage.REDACT_IMAGE_NONE);

  // Add replacement text as FreeText annotation
  // This uses the page's own coordinate system
  var ta = page.createAnnotation("FreeText");
  ta.setRect([x0, y0, x1, y1]);
  ta.setContents(e.newText);
  // DefaultAppearance: font size in pts, black color
  ta.setDefaultAppearance("Helv", e.pdfFontSize || 12, [0, 0, 0]);
  ta.update();
}

// Flatten annotations into content stream so they are permanent
doc.save(${JSON.stringify(outFile)}, "garbage=compact,compress");
`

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
