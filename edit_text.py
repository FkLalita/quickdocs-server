"""
Font-preserving text edit for a single PDF page.
Reads a JSON job from stdin, writes the edited PDF to stdout (binary).
"""
import sys
import os
import json
import fitz  # PyMuPDF

FALLBACK_ALIAS = "qd-fallback-sans"

# Liberation Sans ships with the fonts-liberation apt package already
# installed in the Dockerfile — metric-compatible with Arial/Helvetica.
# Base-14 names like "helv" have NO real buffer (they're built into MuPDF's
# engine, not files), so fitz.Font("helv").buffer returns nothing usable.
# We need an actual font file on disk for insert_font/insert_text.
FALLBACK_FONT_PATHS = [
    "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
    "/usr/share/fonts/truetype/liberation2/LiberationSans-Regular.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
]

def find_span_font(page, rect):
    d = page.get_text("dict")
    for block in d.get("blocks", []):
        for line in block.get("lines", []):
            for span in line.get("spans", []):
                sbbox = fitz.Rect(span["bbox"])
                if sbbox.intersects(rect):
                    return span["font"], span.get("size", None)
    return None, None

def extract_and_register_font(doc, page, fontname):
    """Try to extract the real embedded font bytes and register them on the doc.
    Returns the fontname alias to use for insert_text, or None to fall back."""
    if not fontname:
        return None
    for f in page.get_fonts(full=True):
        xref, ext, ftype, basefont, name, encoding = f[:6]
        if basefont == fontname or name == fontname:
            try:
                extracted = doc.extract_font(xref)
                fontbuffer = extracted[-1]
                if not fontbuffer or len(fontbuffer) == 0:
                    return None
                alias = f"F{xref}"
                try:
                    page.insert_font(fontname=alias, fontbuffer=fontbuffer)
                    return alias
                except Exception as insert_err:
                    print(f"insert_font failed for {fontname}: {insert_err}", file=sys.stderr)
                    return None
            except Exception as extract_err:
                print(f"extract_font failed for {fontname}: {extract_err}", file=sys.stderr)
                return None
    return None

def ensure_fallback_font(page):
    """Register a real file-backed sans font as the fallback, once per page."""
    for path in FALLBACK_FONT_PATHS:
        if os.path.exists(path):
            try:
                page.insert_font(fontname=FALLBACK_ALIAS, fontfile=path)
                return FALLBACK_ALIAS
            except Exception as e:
                print(f"insert_font failed for fallback {path}: {e}", file=sys.stderr)
                continue
    print("FATAL: no fallback font file found on disk", file=sys.stderr)
    return None

def main():
    job = json.load(sys.stdin.buffer)
    doc = fitz.open(job["pdf_path"])
    page = doc[job["page_index"]]

    fallback_alias = ensure_fallback_font(page)
    if fallback_alias is None:
        raise RuntimeError("No usable fallback font found on server — cannot insert text safely")

    for edit in job["edits"]:
        rect = fitz.Rect(edit["x"], edit["y"], edit["x"] + edit["w"], edit["y"] + edit["h"])

        orig_fontname, orig_size = find_span_font(page, rect)
        real_font_alias = extract_and_register_font(doc, page, orig_fontname)

        page.add_redact_annot(rect, fill=(1, 1, 1))
        page.apply_redactions()

        color = tuple(edit.get("color", [0, 0, 0]))
        size = edit.get("font_size", orig_size or 11)
        baseline_y = edit["y"] + size * 0.85

        page.insert_text(
            (edit["x"], baseline_y),
            edit["new_text"],
            fontsize=size,
            fontname=real_font_alias if real_font_alias else fallback_alias,
            color=color,
        )

    out = doc.tobytes(garbage=4, deflate=True)
    sys.stdout.buffer.write(out)

if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        print(f"FATAL: {e}", file=sys.stderr)
        sys.exit(1)
