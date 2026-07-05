#!/usr/bin/env python3
"""
Exports a full-page reflow edit: samples the ORIGINAL page's real font
BYTES at each segment's source location (before anything is touched),
redacts the page's content area, reinserts current (possibly reflowed)
text using those cached real font bytes, and inserts brand new PDF pages
for any content that overflowed.

Key fix vs the previous version: font bytes are extracted and cached in
memory ONCE, before redaction. We never try to re-look-up a font by name
after redaction, because redaction deletes the original text — and once
nothing references that font anymore, PyMuPDF can no longer find it via
get_fonts(). The cached bytes are the only thing that survives.
"""
import sys
import os
import json
import fitz  # PyMuPDF

FALLBACK_REGULAR_ALIAS = "qd-fallback-regular"
FALLBACK_BOLD_ALIAS = "qd-fallback-bold"

REGULAR_PATHS = [
    "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
    "/usr/share/fonts/truetype/liberation2/LiberationSans-Regular.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
]
BOLD_PATHS = [
    "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
    "/usr/share/fonts/truetype/liberation2/LiberationSans-Bold.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
]

def first_existing(paths):
    for p in paths:
        if os.path.exists(p):
            return p
    return None

def find_font_at_point(page, x, y):
    """Finds the font name in use at (x, y) on the page, via a text-dict scan."""
    d = page.get_text("dict")
    point = fitz.Point(x, y)
    for block in d.get("blocks", []):
        for line in block.get("lines", []):
            for span in line.get("spans", []):
                bbox = fitz.Rect(span["bbox"])
                if bbox.contains(point):
                    return span["font"]
    return None

def extract_font_bytes(doc, page, fontname):
    """Extracts the real embedded font BYTES for `fontname`, if findable and
    embeddable. Returns raw bytes, or None. Must be called BEFORE redaction —
    once the original text is gone, the font can no longer be located here."""
    if not fontname:
        return None
    for f in page.get_fonts(full=True):
        xref, ext, ftype, basefont, name, encoding = f[:6]
        if basefont == fontname or name == fontname:
            try:
                extracted = doc.extract_font(xref)
                fontbuffer = extracted[-1]
                if fontbuffer and len(fontbuffer) > 0:
                    return fontbuffer
            except Exception as e:
                print(f"extract_font failed for {fontname}: {e}", file=sys.stderr)
                return None
    return None

def register_fallback_fonts(page):
    reg = first_existing(REGULAR_PATHS)
    bold = first_existing(BOLD_PATHS)
    if not reg:
        raise RuntimeError("No fallback regular font file found on server")
    page.insert_font(fontname=FALLBACK_REGULAR_ALIAS, fontfile=reg)
    has_bold = False
    if bold:
        page.insert_font(fontname=FALLBACK_BOLD_ALIAS, fontfile=bold)
        has_bold = True
    return has_bold

def draw_segments(page, segments, has_fallback_bold):
    for seg in segments:
        alias = seg.get("_alias")
        if not alias:
            alias = FALLBACK_BOLD_ALIAS if (seg.get("bold") and has_fallback_bold) else FALLBACK_REGULAR_ALIAS
        size = seg["font_size"]
        baseline_y = seg["y"] + size * 0.8
        color = tuple(c / 255.0 for c in seg.get("color", [0, 0, 0]))
        page.insert_text(
            (seg["x"], baseline_y),
            seg["text"],
            fontsize=size,
            fontname=alias,
            color=color,
        )

def main():
    job = json.load(sys.stdin.buffer)
    doc = fitz.open(job["pdf_path"])

    page_index = job["page_index"]
    page = doc[page_index]

    layout_pages = job["layout_pages"]
    first_page_segments = layout_pages[0]

    # 1. BEFORE redaction: sample the real font NAME at each segment's
    # original location, then extract the actual font BYTES while the
    # original text/resources are still intact. Cache bytes in memory,
    # deduped by font name so we only extract each distinct font once.
    bytes_cache = {}
    for seg in first_page_segments:
        ox, oy = seg.get("orig_x"), seg.get("orig_y")
        if ox is None or oy is None:
            seg["_font_bytes"] = None
            continue
        fname = find_font_at_point(page, ox, oy)
        if fname is None:
            seg["_font_bytes"] = None
            continue
        if fname not in bytes_cache:
            bytes_cache[fname] = extract_font_bytes(doc, page, fname)
        seg["_font_bytes"] = bytes_cache[fname]

    # 2. NOW redact the original content area.
    rect = fitz.Rect(
        job["redact_rect"]["x"],
        job["redact_rect"]["y"],
        job["redact_rect"]["x"] + job["redact_rect"]["w"],
        job["redact_rect"]["y"] + job["redact_rect"]["h"],
    )
    page.add_redact_annot(rect, fill=(1, 1, 1))
    page.apply_redactions()

    # 3. Register fallback fonts AFTER redaction (redaction can rewrite the
    # resource dict, so registration must happen fresh here regardless).
    has_fallback_bold = register_fallback_fonts(page)

    # 4. Register each distinct cached font buffer under a fresh alias, NOW
    # (post-redaction) — using the bytes captured in step 1, never a lookup.
    alias_by_bytes_id = {}
    for seg in first_page_segments:
        fbytes = seg.get("_font_bytes")
        if not fbytes:
            seg["_alias"] = None
            continue
        key = id(fbytes)
        if key not in alias_by_bytes_id:
            alias = f"qd-real-{len(alias_by_bytes_id)}"
            try:
                page.insert_font(fontname=alias, fontbuffer=fbytes)
                alias_by_bytes_id[key] = alias
            except Exception as e:
                print(f"insert_font (real) failed: {e}", file=sys.stderr)
                alias_by_bytes_id[key] = None
        seg["_alias"] = alias_by_bytes_id[key]

    draw_segments(page, first_page_segments, has_fallback_bold)

    # 5. Insert brand new PDF pages for overflow content. No "original" page
    # exists to sample fonts from, so these always use the fallback font —
    # an honest, permanent limitation for genuinely new pages.
    width = job["page_width"]
    height = job["page_height"]
    for i, segments in enumerate(layout_pages[1:], start=1):
        new_page = doc.new_page(pno=page_index + i, width=width, height=height)
        new_has_bold = register_fallback_fonts(new_page)
        draw_segments(new_page, segments, new_has_bold)

    out = doc.tobytes(garbage=4, deflate=True)
    sys.stdout.buffer.write(out)

if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        print(f"FATAL: {e}", file=sys.stderr)
        sys.exit(1)
