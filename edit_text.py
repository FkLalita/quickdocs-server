import sys
import json
import fitz  # PyMuPDF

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
    Returns the fontname to use for insert_text, or None to fall back safely."""
    if not fontname:
        return None
    for f in page.get_fonts(full=True):
        xref, ext, ftype, basefont, name, encoding = f[:6]
        if basefont == fontname or name == fontname:
            try:
                extracted = doc.extract_font(xref)
                fontbuffer = extracted[-1]
                # Guard: font may not be embeddable (base-14, non-embedded, etc.)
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

def main():
    job = json.load(sys.stdin.buffer)
    doc = fitz.open(job["pdf_path"])
    page = doc[job["page_index"]]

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
            fontname=real_font_alias if real_font_alias else "helv",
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
