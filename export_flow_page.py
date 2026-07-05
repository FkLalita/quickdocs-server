#!/usr/bin/env python3
"""
Exports a full-page reflow edit: redacts the original page's content area,
reinserts the current (possibly reflowed) text, and inserts brand new PDF
pages for any content that overflowed onto additional layout pages.

Job shape (stdin JSON):
{
  "pdf_path": "/tmp/xxx.pdf",
  "page_index": 0,
  "page_width": 612.0,
  "page_height": 792.0,
  "redact_rect": {"x":36,"y":36,"w":540,"h":720},
  "layout_pages": [
    [ {"x":72,"y":52,"text":"Faruq...","font_family":"Arial, sans-serif","font_size":25.9,"bold":false,"italic":false,"color":[0,0,0]}, ... ],
    [ ... ]  // additional entries = additional NEW pdf pages inserted after page_index
  ]
}
"""
import sys
import os
import json
import fitz  # PyMuPDF

REGULAR_ALIAS = "qd-flow-regular"
BOLD_ALIAS = "qd-flow-bold"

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

def register_fonts(page):
    reg = first_existing(REGULAR_PATHS)
    bold = first_existing(BOLD_PATHS)
    if not reg:
        raise RuntimeError("No fallback regular font file found on server")
    page.insert_font(fontname=REGULAR_ALIAS, fontfile=reg)
    if bold:
        page.insert_font(fontname=BOLD_ALIAS, fontfile=bold)
    return bold is not None

def draw_segments(page, segments, has_bold):
    for seg in segments:
        alias = BOLD_ALIAS if (seg.get("bold") and has_bold) else REGULAR_ALIAS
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

    # 1. Redact the entire original content area of this page.
    rect = fitz.Rect(
        job["redact_rect"]["x"],
        job["redact_rect"]["y"],
        job["redact_rect"]["x"] + job["redact_rect"]["w"],
        job["redact_rect"]["y"] + job["redact_rect"]["h"],
    )
    page.add_redact_annot(rect, fill=(1, 1, 1))
    page.apply_redactions()

    # 2. Register fonts AFTER redaction (redaction can rewrite the resource dict).
    has_bold = register_fonts(page)

    layout_pages = job["layout_pages"]

    # 3. Reinsert text for the first (original) page.
    draw_segments(page, layout_pages[0], has_bold)

    # 4. Insert brand new PDF pages for any overflow content.
    width = job["page_width"]
    height = job["page_height"]
    for i, segments in enumerate(layout_pages[1:], start=1):
        new_page = doc.new_page(pno=page_index + i, width=width, height=height)
        new_has_bold = register_fonts(new_page)
        draw_segments(new_page, segments, new_has_bold)

    out = doc.tobytes(garbage=4, deflate=True)
    sys.stdout.buffer.write(out)

if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        print(f"FATAL: {e}", file=sys.stderr)
        sys.exit(1)
