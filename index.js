const express  = require('express')
const cors     = require('cors')
const { execSync, spawnSync } = require('child_process')
const fs       = require('fs')
const path     = require('path')
const os       = require('os')

const app = express()
app.use(cors())
app.use(express.json({ limit: '50mb' }))

function tmpFile(ext) {
  return path.join(os.tmpdir(), `qd_${Date.now()}_${Math.random().toString(36).slice(2)}${ext}`)
}

// Check what PDF tools are available
const hasMuPDF    = (() => { try { execSync('mutool -v 2>&1'); return true } catch { return false } })()
const hasGS       = (() => { try { execSync('gs --version 2>&1');  return true } catch { return false } })()
const hasPdftk    = (() => { try { execSync('pdftk --version 2>&1'); return true } catch { return false } })()

console.log({ hasMuPDF, hasGS, hasPdftk })

// ── Health check ──────────────────────────────────────────────────────────────
app.get('/', (req, res) => {
  res.json({ ok: true, tools: { hasMuPDF, hasGS, hasPdftk } })
})

// ── POST /edit-text ───────────────────────────────────────────────────────────
// Body: { pdfBase64: string, edits: [{pageIndex, originalText, newText, x, y, width, height, fontSize, fontName}] }
// Strategy:
//   1. Try mutool draw (MuPDF) — best quality
//   2. Fallback: return error, client uses pdf-lib
app.post('/edit-text', async (req, res) => {
  const { pdfBase64, edits } = req.body
  if (!pdfBase64 || !edits?.length) {
    return res.status(400).json({ error: 'Missing pdfBase64 or edits' })
  }

  const inFile  = tmpFile('.pdf')
  const outFile = tmpFile('.pdf')

  try {
    // Write input PDF
    fs.writeFileSync(inFile, Buffer.from(pdfBase64, 'base64'))

    if (hasMuPDF) {
      // Build a JavaScript script for mutool run
      // mutool run executes JS with access to mupdf bindings
      const scriptFile = tmpFile('.js')
      const editsJson  = JSON.stringify(edits)

      const script = `
var doc = mupdf.Document.openDocument(${JSON.stringify(inFile)}, "application/pdf")
var edits = ${editsJson}

for (var i = 0; i < edits.length; i++) {
  var edit = edits[i]
  var page = doc.loadPage(edit.pageIndex)
  var pageRect = page.getBounds()
  var pageH = pageRect[3]

  // Redact original text — MuPDF redaction ACTUALLY removes glyphs
  var annot = page.createAnnotation("Redact")
  // Convert PDF coords: y from bottom → y from top for MuPDF rect
  // MuPDF rect is [x0, y0, x1, y1] from top-left
  var x0 = edit.x - 1
  var y0 = pageH - (edit.y + edit.height) - 2
  var x1 = edit.x + edit.width + 2
  var y1 = pageH - edit.y + 2
  annot.setRect([x0, y0, x1, y1])
  annot.update()
  page.applyRedactions(true, 2)  // 2 = redact with white

  // Draw new text
  var writer = new mupdf.DocumentWriter(doc, "pdf", "")
  // Use page.insertText if available, otherwise use draw device
  // Simple approach: add a text annotation (FreeText) at the position
  var textAnnot = page.createAnnotation("FreeText")
  textAnnot.setRect([x0, y0 + 2, x1, y1 - 2])
  textAnnot.setContents(edit.newText)
  textAnnot.setDefaultAppearance("/" + (edit.fontName || "Helv") + " " + (edit.fontSize || 12) + " Tf 0 0 0 rg")
  textAnnot.update()
}

doc.save(${JSON.stringify(outFile)}, "linearize=no,garbage=compact")
`
      fs.writeFileSync(scriptFile, script)

      const result = spawnSync('mutool', ['run', scriptFile], {
        timeout: 30000,
        encoding: 'utf8',
      })

      fs.unlinkSync(scriptFile)

      if (result.status !== 0) {
        throw new Error(`mutool failed: ${result.stderr || result.stdout}`)
      }

    } else {
      // No MuPDF — tell client to use pdf-lib fallback
      return res.json({ fallback: true, reason: 'mutool not available on server' })
    }

    const outBytes = fs.readFileSync(outFile)
    res.json({ pdf: outBytes.toString('base64') })

  } catch (e) {
    console.error('/edit-text error:', e.message)
    res.status(500).json({ error: e.message })
  } finally {
    try { fs.unlinkSync(inFile)  } catch {}
    try { fs.unlinkSync(outFile) } catch {}
  }
})

// ── POST /compress ────────────────────────────────────────────────────────────
app.post('/compress', async (req, res) => {
  const { pdfBase64, quality } = req.body
  const inFile  = tmpFile('.pdf')
  const outFile = tmpFile('.pdf')
  try {
    fs.writeFileSync(inFile, Buffer.from(pdfBase64, 'base64'))

    if (hasGS) {
      const q = quality || 'ebook'   // screen | ebook | printer | prepress
      spawnSync('gs', [
        '-sDEVICE=pdfwrite', '-dCompatibilityLevel=1.4',
        `-dPDFSETTINGS=/${q}`, '-dNOPAUSE', '-dQUIET', '-dBATCH',
        `-sOutputFile=${outFile}`, inFile
      ], { timeout: 60000 })
    } else if (hasMuPDF) {
      spawnSync('mutool', ['clean', '-gggg', '-z', inFile, outFile], { timeout: 30000 })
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

const PORT = process.env.PORT || 3001
app.listen(PORT, () => console.log(`QuickDocs server on port ${PORT}`))
