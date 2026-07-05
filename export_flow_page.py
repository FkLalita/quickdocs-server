#!/usr/bin/env python3
"""
Exports a full-page reflow edit: samples the ORIGINAL page's real fonts at
each segment's source location, redacts the page's content area, reinserts
current (possibly reflowed) text using those real fonts where found, and
inserts brand new PDF pages for any content that overflowed.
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
    """Finds the font name in use at (x, y) on the ORIGINAL page, before any
    redaction touches it. Returns the raw font name PyMuPDF reports, or None."""
    d = page.get_text("dict")
    point = fitz.Point(x, y)
    for block in d.get("blocks", []):
        for line in block.get("lines", []):
            for span in line.get("spans", []):
                bbox = fitz.Rect(span["bbox"])
                if bbox.contains(point):
                    return span["font"]
    return None

def sample_fonts_for_segments(page, segments):
    """For each segment with orig_x/orig_y, look up the real font name in use
    there on the ORIGINAL (pre-redaction) page. Returns segment index -> font
    name (or None if no sample point or nothing found)."""
    result = {}
    for i, seg in enumerate(segments):
        ox, oy = seg.get("orig_x"), seg.get("orig_y")
        if ox is None or oy is None:
            result[i] = None
            continue
        result[i] = find_font_at_point(page, ox, oy)
    return result

def extract_and_register_font(doc, page, fontname, alias_prefix):
    """Extracts the real embedded font bytes for `fontname` (as found via
    get_fonts) and registers it under a fresh alias. Returns the alias, or
    None if extraction/registration isn't possible."""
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
                alias = f"{alias_prefix}{xref}"
                try:
                    page.insert_font(fontname=alias, fontbuffer=fontbuffer)
                    return alias
                except Exception as e:
                    print(f"insert_font failed for {fontname}: {e}", file=sys.stderr)
                    return None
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

def draw_segments(doc, page, segments, sampled_fonts, has_fallback_bold):
    """sampled_fonts: dict segment-index -> raw original font name (or None).
    Extraction of that font must happen on THIS page before it's redacted —
    caller is responsible for calling this only once, before redaction, to
    register aliases, then again after redaction to actually draw using
    those already-registered aliases (registration and drawing are split
    across the redaction boundary, same reasoning as edit_text.py)."""
    for i, seg in enumerate(segments):
        alias = seg.get("_resolved_alias")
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

    # 1. BEFORE redaction: sample real fonts at each segment's original
    # location, and extract+register them under fresh aliases while the
    # original glyphs/font resources are still intact.
    font_names = sample_fonts_for_segments(page, first_page_segments)
    for i, seg in enumerate(first_page_segments):
        alias = extract_and_register_font(doc, page, font_names.get(i), "qd-real-")
        seg["_resolved_alias"] = alias  # None if extraction failed — falls back later

    # 2. NOW redact the original content area (this can rewrite the resource
    # dict, so all extraction above had to happen first).
    rect = fitz.Rect(
        job["redact_rect"]["x"],
        job["redact_rect"]["y"],
        job["redact_rect"]["x"] + job["redact_rect"]["w"],
        job["redact_rect"]["y"] + job["redact_rect"]["h"],
    )
    page.add_redact_annot(rect, fill=(1, 1, 1))
    page.apply_redactions()

    # 3. Register fallback fonts AFTER redaction too (same reasoning) —
    # used for any segment whose real font extraction failed.
    has_fallback_bold = register_fallback_fonts(page)

    # Re-register the previously-extracted real fonts, since redaction may
    # have invalidated them just like it would the fallback.
    for i, seg in enumerate(first_page_segments):
        if seg.get("_resolved_alias") and font_names.get(i):
            # Re-extract+re-register now that redaction has settled — the
            # xref-based alias from step 1 may no longer be valid post-redaction.
            alias = extract_and_register_font(doc, page, font_names.get(i), "qd-real2-")
            seg["_resolved_alias"] = alias

    draw_segments(doc, page, first_page_segments, font_names, has_fallback_bold)

    # 4. Insert brand new PDF pages for overflow content. These have no
    # "original" page to sample fonts from, so they always use the fallback
    # font — this is the expected, honest limitation for genuinely new pages.
    width = job["page_width"]
    height = job["page_height"]
    for i, segments in enumerate(layout_pages[1:], start=1):
        new_page = doc.new_page(pno=page_index + i, width=width, height=height)
        new_has_bold = register_fallback_fonts(new_page)
        draw_segments(doc, new_page, segments, {}, new_has_bold)

    out = doc.tobytes(garbage=4, deflate=True)
    sys.stdout.buffer.write(out)

if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        print(f"FATAL: {e}", file=sys.stderr)
        sys.exit(1)
