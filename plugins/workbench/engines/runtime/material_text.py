"""Turn confirmed materials into shared text records with stable source locations."""
from contextlib import closing, nullcontext
from pathlib import Path, PurePosixPath
from unicodedata import combining, normalize
from urllib.parse import unquote, urlsplit

from .mineru import IMAGE_TYPES, MinerU
from .sources import extract_docx


def source_location(record):
    return {key: record[key] for key in (
        'locator', 'materialId', 'page', 'origin', 'block', 'bbox', 'parserVersion', 'regions',
    ) if key in record}


def source_anchor(record):
    return dict(id=record['id'], quote=record['text'][:1000], **source_location(record))


def image_text(mineru, raw, suffix, cache):
    parsed = mineru.parse(raw, suffix, cache)
    return {
        'text': '\n'.join(row['text'] for row in parsed['records'] if row['text']),
        'origin': 'ocr-image', 'parserVersion': parsed['version'], 'parseKey': parsed['key'],
        'regions': [{'block': row['block'], 'bbox': row['bbox']} for row in parsed['records'] if row['bbox']],
    }


def comparable_ocr(text):
    normalized = normalize('NFKD', text.casefold().replace('’', "'"))
    unaccented = ''.join(char for char in normalized if not combining(char))
    return ' '.join(unaccented.split())


def pdf_records(path, name, pages, mineru, cache, gaps):
    by_page = {}
    parsed = mineru.parse(path.read_bytes(), '.pdf', cache) if mineru else None
    if parsed:
        for row in parsed['records']:
            if not 1 <= row['page'] <= len(pages):
                raise ValueError(f'{name} 的 MinerU 页码超出原件范围')
            by_page.setdefault(row['page'], []).append(row)
    for number, page in enumerate(pages, 1):
        locator = f'{name}，第 {number} 页'
        native = page.extract_text()
        rows = by_page.get(number, [])
        text_rows = [row for row in rows if row['origin'] != 'ocr-image']
        visual_rows = [row for row in rows if row['origin'] == 'ocr-image']
        origin = 'ocr' if not native.strip() or any(row['origin'] == 'ocr' for row in text_rows) else 'parsed'
        if text_rows:
            yield dict(locator=locator + ('（OCR）' if origin == 'ocr' else ''), page=number,
                       text='\n\n'.join(row['text'] for row in text_rows), origin=origin,
                       regions=[{'block': row['block'], 'bbox': row['bbox']} for row in text_rows if row['bbox']],
                       parseKey=parsed['key'], parserVersion=parsed['version'])
        elif native.strip():
            yield dict(locator=locator, page=number, text=native, ordinal=number)
        elif gaps is not None:
            gaps.append(dict(locator=locator, message='未读到页面正文，请核对原件。'))
        if not parsed:
            continue
        embedded = []
        if native.strip():
            # A layout region can cover only one part of an embedded diagram.
            # OCR the original raster too so labels elsewhere remain available.
            for index, image_key in enumerate(page.images.keys(), 1):
                label = f'{locator}，嵌入图像 {index}（OCR）'
                try:
                    image = page.images[image_key]
                    suffix = Path(image.name).suffix.lower()
                except Exception:
                    suffix = ''
                if suffix in IMAGE_TYPES:
                    row = image_text(mineru, image.data, suffix, cache)
                    if row['text']:
                        embedded.append(comparable_ocr(row['text']))
                        yield dict(locator=label, page=number, **row)
                        continue
                if gaps is not None:
                    gaps.append(dict(locator=label, message='嵌入图像格式或文字需要人工核对。'))
        for row in visual_rows:
            label = f'{locator}，图像区块 {row["block"]}（OCR）'
            if row['text']:
                label_text = comparable_ocr(row['text'])
                if len(label_text) < 40 or not any(label_text in raster for raster in embedded):
                    yield {**row, 'locator': label, 'parseKey': parsed['key'], 'parserVersion': parsed['version']}
            elif gaps is not None:
                gaps.append(dict(locator=label, message='插图中未识别到文字，请核对原件。'))


def docx_records(path, item, mineru, cache, gaps, text_only):
    images = {}

    class Images:
        def blob(self, raw):
            key = len(images)
            if mineru:
                images[key] = raw
            return key

    for ordinal, part in enumerate(extract_docx(Images(), path.read_bytes(), item['id']), 1):
        locator = f'{item["name"]}，{part["locator"]}'
        if part['kind'] == 'text':
            yield dict(locator=locator, text=part['text'], ordinal=ordinal)
        elif part['kind'] == 'image' and mineru:
            row = image_text(mineru, images[part['blob']], Path(part['filename']).suffix.lower(), cache)
            if row['text']:
                yield dict(locator=locator + f' {part["filename"]}（OCR）', ordinal=ordinal, **row)
            elif gaps is not None:
                gaps.append(dict(locator=locator, message='插图中未识别到文字，请核对原件。'))
        else:
            if not mineru:
                yield dict(locator=locator, text='' if text_only else '图像需在原件核对。' + part['text'], ordinal=ordinal)
            if gaps is not None:
                gaps.append(dict(locator=locator, message='插图需要 MinerU 或人工核对。'))


def markdown_images(content):
    from markdown_it import MarkdownIt

    for token in MarkdownIt('commonmark').parse(content):
        if token.type != 'inline' or token.map is None:
            continue
        for child in token.children or ():
            if child.type == 'image':
                first, last = token.map[0] + 1, token.map[1]
                yield str(first) if first == last else f'{first}–{last}', child.attrGet('src')


def source_records(files, *, text_only=False, gaps=None, strict=True):
    from pypdf import PdfReader

    configured = MinerU.configured()
    by_name = {}
    related = {}
    content = {}
    records = []
    pdf_pages = 0
    for item in files:
        if Path(item['name']).suffix.lower() in IMAGE_TYPES:
            by_name.setdefault(item['name'], []).append(item['id'])
    with closing(configured) if configured else nullcontext() as mineru:
        if mineru or gaps is not None:
            for item in files:
                name = item['name']
                if Path(name).suffix.lower() != '.md':
                    continue
                content[item['id']] = Path(item['path']).read_text(encoding='utf-8-sig')
                for line, source in markdown_images(content[item['id']]):
                    try:
                        url = urlsplit(source)
                        matches = [] if url.scheme or url.netloc or url.path.startswith('/') else by_name.get(
                            PurePosixPath(unquote(url.path)).name, [])
                    except ValueError:
                        matches = []
                    locator = f'{name}，第 {line} 行插图'
                    if len(matches) == 1:
                        related.setdefault(matches[0], []).append(locator)
                    elif gaps is not None:
                        gaps.append(dict(locator=locator, materialId=item['id'],
                                         message='请将对应的本地图片纳入案例并选入本轮。图片文件名须唯一。'))
        for item in files:
            path = Path(item['path'])
            name = item['name']
            sid = item['id']
            suffix = Path(name).suffix.lower()
            cache = Path(item['parseCache']) if mineru else None
            document_gaps = [] if gaps is not None else None
            if item['type'] == 'application/x-smart-ontology-execution':
                continue
            elif item['type'] == 'application/x-smart-ontology-code':
                import json
                rows = (dict(text=row['text'], locator=row['locator'], ordinal=row['ordinal'], origin='code-snapshot')
                        for row in json.loads(path.read_text(encoding='utf-8'))['records'])
            elif item['type'] == 'application/pdf' or suffix == '.pdf':
                pages = PdfReader(path).pages
                pdf_pages += len(pages)
                if len(pages) > 100 or pdf_pages > 120:
                    raise ValueError('此批 PDF 页数超过处理上限，请选取相关页')
                rows = pdf_records(path, name, pages, mineru, cache, document_gaps)
            elif suffix in {'.md', '.txt', '.csv', '.json'}:
                value = content[sid] if sid in content else path.read_text(encoding='utf-8-sig')
                rows = (dict(locator=f'{name}，第 {index} 段', text=paragraph)
                        for index, paragraph in enumerate(value.split('\n\n'), 1))
            elif suffix == '.docx':
                rows = docx_records(path, item, mineru, cache, document_gaps, text_only)
            elif suffix in IMAGE_TYPES and mineru:
                locator = f'{name}（OCR）'
                if sid in related:
                    locator += ' · ' + '；'.join(related[sid][:3])
                rows = [dict(locator=locator, **image_text(mineru, path.read_bytes(), suffix, cache))]
            elif suffix in IMAGE_TYPES:
                if strict:
                    raise ValueError(f'{name} 需要配置 MinerU 才能用于抽取')
                rows = []
            else:
                raise ValueError(f'无法读取 {name}，请选择 PDF、DOCX、UTF-8 文本或支持的图片格式')
            before = len(records)
            for index, row in enumerate(rows, 1):
                if not row['text'] or not row['text'].strip():
                    continue
                key = f"ocr:{row.pop('parseKey')}:" if 'parseKey' in row else ''
                ordinal = row.pop('ordinal', index)
                records.append(dict(id=f'{sid}:{key}{ordinal}', family=sid, materialId=sid, page=None) | row)
            if len(records) == before:
                message = '图片需要配置 MinerU。' if suffix in IMAGE_TYPES and not mineru else '未识别到可抽取的文字，请提供经核对的转写。'
                if strict:
                    raise ValueError(f'{name}，{message}')
                if document_gaps is not None:
                    document_gaps.append(dict(locator=name, message=message))
            if gaps is not None:
                gaps.extend(dict(materialId=sid, **gap) for gap in document_gaps)
    if sum(len(row['text']) for row in records) > 240_000 and not all(item['type'] in {'application/x-smart-ontology-code', 'application/x-smart-ontology-execution'} for item in files):
        raise ValueError('本次选中的文本超过处理上限，请缩小材料范围')
    return records
