const express = require('express')
const cors    = require('cors')
const { spawnSync, execSync } = require('child_process')
const fs   = require('fs')
const path = require('path')
const os   = require('os')

const app = express()
app.use(cors({ origin: '*' }))
app.use(express.json({ limit: '50mb' }))

function tmp(ext) {
  return path.join(
    os.tmpdir(),
    'qd_' + Date.now() + '_' + Math.random().toString(36).slice(2) + ext
  )
}

// Detect available tools
const hasLibreOffice = (function () {
  try {
    const r = spawnSync('which', ['soffice'])
    return r.status === 0
  } catch (e) { return false }
})()

const hasGS = (function () {
  try {
    const r = spawnSync('which', ['gs'])
    return r.status === 0
  } catch (e) { return false }
})()

const hasPdfToText = (function () {
  try {
    const r = spawnSync('which', ['pdftotext'])
    return r.status === 0
  } catch (e) { return false }
})()

console.log('Tools:', { hasLibreOffice, hasGS, hasPdfToText })

// Health check
app.get('/', function (req, res) {
  res.json({ ok: true, tools: { hasLibreOffice, hasGS, hasPdfToText } })
})

// ── /pdf-to-docx ─────────────────────────────────────────────────────────────
// PDF → DOCX using LibreOffice
// Returns: { docxBase64 }
app.post('/pdf-to-docx', function (req, res) {
  const pdfBase64 = req.body.pdfBase64
  if (!pdfBase64) return res.status(400).json({ error: 'Missing pdfBase64' })
  if (!hasLibreOffice) return res.status(503).json({ error: 'LibreOffice not installed' })

  const inFile  = tmp('.pdf')
  const outDir  = os.tmpdir()

  try {
    fs.writeFileSync(inFile, Buffer.from(pdfBase64, 'base64'))

    // LibreOffice converts PDF → DOCX
    const result = spawnSync('soffice', [
      '--headless',
      '--infilter=writer_pdf_import',
      '--convert-to', 'docx',
      '--outdir', outDir,
      inFile
    ], { timeout: 120000, encoding: 'utf8' })

    if (result.status !== 0) {
      throw new Error('LibreOffice convert failed: ' + (result.stderr || result.stdout || 'unknown'))
    }

    // LibreOffice names output as <inputname>.docx
    const baseName = path.basename(inFile, '.pdf')
    const outFile  = path.join(outDir, baseName + '.docx')

    if (!fs.existsSync(outFile)) {
      throw new Error('LibreOffice produced no output file. stderr: ' + result.stderr)
    }

    const docxBytes = fs.readFileSync(outFile)
    fs.unlinkSync(outFile)

    res.json({ docxBase64: docxBytes.toString('base64') })

  } catch (e) {
    console.error('/pdf-to-docx error:', e.message)
    res.status(500).json({ error: e.message })
  } finally {
    try { fs.unlinkSync(inFile) } catch (e) {}
  }
})

// ── /docx-to-pdf ─────────────────────────────────────────────────────────────
// DOCX → PDF using LibreOffice
// Body: { docxBase64 }
// Returns: { pdfBase64 }
app.post('/docx-to-pdf', function (req, res) {
  const docxBase64 = req.body.docxBase64
  if (!docxBase64) return res.status(400).json({ error: 'Missing docxBase64' })
  if (!hasLibreOffice) return res.status(503).json({ error: 'LibreOffice not installed' })

  const inFile = tmp('.docx')
  const outDir = os.tmpdir()

  try {
    fs.writeFileSync(inFile, Buffer.from(docxBase64, 'base64'))

    const result = spawnSync('soffice', [
      '--headless',
      '--convert-to', 'pdf',
      '--outdir', outDir,
      inFile
    ], { timeout: 120000, encoding: 'utf8' })

    if (result.status !== 0) {
      throw new Error('LibreOffice convert failed: ' + (result.stderr || result.stdout || 'unknown'))
    }

    const baseName = path.basename(inFile, '.docx')
    const outFile  = path.join(outDir, baseName + '.pdf')

    if (!fs.existsSync(outFile)) {
      throw new Error('LibreOffice produced no output. stderr: ' + result.stderr)
    }

    const pdfBytes = fs.readFileSync(outFile)
    fs.unlinkSync(outFile)

    res.json({ pdfBase64: pdfBytes.toString('base64') })

  } catch (e) {
    console.error('/docx-to-pdf error:', e.message)
    res.status(500).json({ error: e.message })
  } finally {
    try { fs.unlinkSync(inFile) } catch (e) {}
  }
})

// ── /compress ─────────────────────────────────────────────────────────────────
app.post('/compress', function (req, res) {
  const pdfBase64 = req.body.pdfBase64
  const quality   = req.body.quality || 'ebook'
  if (!pdfBase64) return res.status(400).json({ error: 'Missing pdfBase64' })

  const inFile  = tmp('.pdf')
  const outFile = tmp('.pdf')

  try {
    fs.writeFileSync(inFile, Buffer.from(pdfBase64, 'base64'))

    if (hasGS) {
      const r = spawnSync('gs', [
        '-sDEVICE=pdfwrite',
        '-dCompatibilityLevel=1.4',
        '-dPDFSETTINGS=/' + quality,
        '-dNOPAUSE', '-dQUIET', '-dBATCH',
        '-sOutputFile=' + outFile,
        inFile
      ], { timeout: 60000 })

      if (r.status !== 0) throw new Error('gs failed: ' + (r.stderr || ''))
    } else {
      return res.json({ fallback: true, reason: 'Ghostscript not installed' })
    }

    const outBytes = fs.readFileSync(outFile)
    res.json({ pdfBase64: outBytes.toString('base64') })

  } catch (e) {
    console.error('/compress error:', e.message)
    res.status(500).json({ error: e.message })
  } finally {
    try { fs.unlinkSync(inFile)  } catch (e) {}
    try { fs.unlinkSync(outFile) } catch (e) {}
  }
})

app.post('/edit-text', function (req, res) {
  const pdfBase64 = req.body.pdfBase64
  const pageIndex = req.body.pageIndex
  const edits = req.body.edits

  if (!pdfBase64) return res.status(400).json({ error: 'Missing pdfBase64' })
  if (typeof pageIndex !== 'number') return res.status(400).json({ error: 'Missing/invalid pageIndex' })
  if (!Array.isArray(edits) || !edits.length) return res.status(400).json({ error: 'Missing edits array' })

  const inFile = tmp('.pdf')

  try {
    fs.writeFileSync(inFile, Buffer.from(pdfBase64, 'base64'))

    const job = JSON.stringify({
      pdf_path: inFile,
      page_index: pageIndex,
      edits: edits
    })

    const r = spawnSync('python3', [path.join(__dirname, 'edit_text.py')], {
      input: job,
      timeout: 30000,
      maxBuffer: 1024 * 1024 * 100, // 100MB
      encoding: null // keep stdout as raw Buffer (binary PDF)
    })

    if (r.status !== 0) {
      const stderr = r.stderr ? r.stderr.toString() : 'unknown error'
      throw new Error('edit_text.py failed: ' + stderr)
    }

    const outBytes = r.stdout
    res.json({ pdfBase64: outBytes.toString('base64') })
  } catch (e) {
    console.error('/edit-text error:', e.message)
    res.status(500).json({ error: e.message })
  } finally {
    try { fs.unlinkSync(inFile) } catch (e) {}
  }
})

app.post('/export-flow-page', function (req, res) {
  const pdfBase64 = req.body.pdfBase64
  const pageIndex = req.body.pageIndex
  const pageWidth = req.body.pageWidth
  const pageHeight = req.body.pageHeight
  const redactRect = req.body.redactRect
  const layoutPages = req.body.layoutPages

  if (!pdfBase64) return res.status(400).json({ error: 'Missing pdfBase64' })
  if (typeof pageIndex !== 'number') return res.status(400).json({ error: 'Missing/invalid pageIndex' })
  if (!redactRect) return res.status(400).json({ error: 'Missing redactRect' })
  if (!Array.isArray(layoutPages) || !layoutPages.length) return res.status(400).json({ error: 'Missing layoutPages' })

  const inFile = tmp('.pdf')

  try {
    fs.writeFileSync(inFile, Buffer.from(pdfBase64, 'base64'))

    const job = JSON.stringify({
      pdf_path: inFile,
      page_index: pageIndex,
      page_width: pageWidth,
      page_height: pageHeight,
      redact_rect: redactRect,
      layout_pages: layoutPages,
    })

    const r = spawnSync('python3', [path.join(__dirname, 'export_flow_page.py')], {
      input: job,
      timeout: 30000,
      maxBuffer: 1024 * 1024 * 100,
      encoding: null
    })

    if (r.status !== 0) {
      const stderr = r.stderr ? r.stderr.toString() : 'unknown error'
      throw new Error('export_flow_page.py failed: ' + stderr)
    }

    res.json({ pdfBase64: r.stdout.toString('base64') })
  } catch (e) {
    console.error('/export-flow-page error:', e.message)
    res.status(500).json({ error: e.message })
  } finally {
    try { fs.unlinkSync(inFile) } catch (e) {}
  }
})

const PORT = process.env.PORT || 10000
app.listen(PORT, '0.0.0.0', function () {
  console.log('QuickDocs server on port ' + PORT)
  console.log('Tools:', { hasLibreOffice, hasGS, hasPdfToText })
})
