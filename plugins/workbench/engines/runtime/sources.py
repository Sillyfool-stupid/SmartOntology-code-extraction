"""Normalize OCR tables and read DOCX in source order."""

import io
import posixpath
import re
import zipfile
from pathlib import PurePath
from xml.etree import ElementTree as ET

NS = {
    "w": "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
    "a": "http://schemas.openxmlformats.org/drawingml/2006/main",
    "r": "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
}
IMAGES = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
}


def prepare_ocr_text(text):
    """Normalize OCR table syntax for the model input, keeping source text intact."""
    lines = text.splitlines(keepends=True)
    changes = []
    fence = None
    block = []

    def finish():
        if not block:
            return
        # An alignment row on its own carries no cells. Keep line boundaries
        # so diagnostics can still refer to the original source line numbers.
        orphan = all(separator for _, _, separator in block)
        for index, normalized, separator in block:
            original = lines[index]
            replacement = normalized
            if orphan:
                replacement = "\n" if original.endswith("\n") else ""
            if replacement != original:
                lines[index] = replacement
                changes.append(
                    {
                        "line": index + 1,
                        "action": "orphan_separator" if orphan else "table_syntax",
                    }
                )
        block.clear()

    for index, line in enumerate(lines):
        stripped = line.strip()
        marker = re.match(r"^(`{3,}|~{3,})", stripped)
        if marker:
            finish()
            token = marker.group(1)
            if fence is None:
                fence = token
            elif (
                token[0] == fence[0]
                and len(token) >= len(fence)
                and not stripped[len(token) :].strip()
            ):
                fence = None
            continue
        if fence:
            continue
        if not (stripped.startswith(("|", "｜")) and stripped.endswith(("|", "｜"))):
            finish()
            continue
        candidate = line.replace("｜", "|")
        cells = candidate.strip()[1:-1].split("|")
        # Accept common OCR dash variants only in separator-only rows.
        separator = bool(cells) and all(
            re.fullmatch(r"\s*[:：]?[\-—–－─]+[:：]?\s*", cell) for cell in cells
        )
        if separator:
            alignment = []
            for cell in cells:
                value = "---"
                if cell.strip().startswith((":", "：")):
                    value = ":" + value
                if cell.strip().endswith((":", "：")):
                    value += ":"
                alignment.append(value)
            candidate = "| " + " | ".join(alignment) + " |"
            if line.endswith("\n"):
                candidate += "\n"
        block.append((index, candidate, separator))
    finish()
    return "".join(lines), changes


def extract_docx(store, raw, sid):
    parts = []

    def add(kind, locator, text="", **extra):
        parts.append(
            dict(
                id=f"{sid}:{len(parts) + 1}",
                kind=kind,
                locator=locator,
                text=text,
                **extra,
            )
        )

    with zipfile.ZipFile(io.BytesIO(raw)) as doc:
        if sum(z.file_size for z in doc.infolist()) > 120 * 1024 * 1024:
            raise ValueError("Word 展开后超过 120 MiB")
        root = ET.fromstring(doc.read("word/document.xml"))
        relpath = "word/_rels/document.xml.rels"
        rels = (
            {
                r.get("Id"): r.get("Target")
                for r in ET.fromstring(doc.read(relpath))
                if r.get("TargetMode") != "External"
            }
            if relpath in doc.namelist()
            else {}
        )

        def paragraph(p, loc):
            txt = "".join(t.text or "" for t in p.findall(".//w:t", NS))
            if txt:
                add("text", loc, txt)
            for b in p.findall(".//a:blip", NS):
                target = rels.get(b.get("{%s}embed" % NS["r"]), "")
                path = posixpath.normpath(posixpath.join("word", target)).lstrip(
                    "/"
                )
                mime = IMAGES.get(PurePath(path).suffix.lower())
                if mime and path in doc.namelist():
                    add(
                        "image",
                        loc + " 插图",
                        txt,
                        blob=store.blob(doc.read(path)),
                        mime=mime,
                        filename=PurePath(path).name,
                    )
                else:
                    add("gap", loc + " 插图", "图像格式或引用需要人工核对")

        body = root.find("w:body", NS)
        if body is None:
            raise ValueError("Word 缺少正文")
        for i, el in enumerate(body, 1):
            if el.tag.endswith("}p"):
                paragraph(el, f"正文 {i}")
            elif el.tag.endswith("}tbl"):
                for row, tr in enumerate(el.findall("w:tr", NS), 1):
                    for col, tc in enumerate(tr.findall("w:tc", NS), 1):
                        merge = tc.find("w:tcPr/w:vMerge", NS)
                        span = tc.find("w:tcPr/w:gridSpan", NS)
                        loc = f"表 {i} 行 {row} 单元格 {col}"
                        if span is not None:
                            loc += " 跨列 " + str(span.get("{%s}val" % NS["w"]))
                        if merge is not None:
                            loc += " 纵向合并 " + merge.get(
                                "{%s}val" % NS["w"], "continue"
                            )
                        for p in tc.findall(".//w:p", NS):
                            paragraph(p, loc)
    if not parts:
        raise ValueError("未找到可处理的正文或图像")
    return parts
