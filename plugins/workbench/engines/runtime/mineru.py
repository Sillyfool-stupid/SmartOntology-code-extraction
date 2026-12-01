"""Client for the MinerU v1 file-parse service and its structured ZIP output."""
from contextlib import contextmanager
from hashlib import sha256
from html.parser import HTMLParser
from io import BytesIO
import json
from math import isfinite
import os
from pathlib import Path, PurePosixPath
import re
from tempfile import NamedTemporaryFile
from time import monotonic, sleep
from urllib.parse import urlsplit
from uuid import uuid4
from zipfile import BadZipFile, ZipFile

try:
    from fcntl import flock, LOCK_EX
except ImportError:  # Windows uses a byte-range lock, released when the file closes.
    import msvcrt

    LOCK_EX = msvcrt.LK_LOCK

    def flock(file, mode):
        file.seek(0)
        msvcrt.locking(file.fileno(), mode, 1)

import httpx


IMAGE_TYPES = {'.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp'}
ZIP_LIMIT = 64 * 1024 * 1024
IMAGE_LIMIT = 20 * 1024 * 1024
VISUAL_BLOCKS = {'image', 'chart'}
ACTIVE_STATES = {'prepared', 'submitting', 'waiting-file', 'pending', 'running'}


class HtmlText(HTMLParser):
    """Keep table cell boundaries while stripping markup in structured output."""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.parts = []

    def handle_data(self, data):
        self.parts.append(data)

    def handle_endtag(self, tag):
        if tag in {'td', 'th'}:
            self.parts.append(' | ')
        if tag in {'tr', 'p', 'li'}:
            self.parts.append('\n')


def text(value):
    if isinstance(value, str):
        return value.strip()
    if isinstance(value, list):
        return '\n'.join(part for item in value if (part := text(item)))
    if not isinstance(value, dict):
        return ''
    for key in ('text', 'content', 'body', 'markdown'):
        if rendered := text(value.get(key)):
            return rendered
    if isinstance(value.get('html'), str):
        parser = HtmlText()
        parser.feed(value['html'])
        return ''.join(parser.parts).strip()
    return ''


def image_paths(value):
    if isinstance(value, dict):
        for key, item in value.items():
            if isinstance(item, str) and key in {'image_source', 'image_path', 'img_path'}:
                yield item
            elif isinstance(item, (list, dict)):
                yield from image_paths(item)
    elif isinstance(value, list):
        for item in value:
            yield from image_paths(item)


def rectangle(value):
    if isinstance(value, list) and len(value) == 4 and all(type(x) in (int, float) and isfinite(x) for x in value):
        return value
    return None


@contextmanager
def bundle(data):
    with ZipFile(BytesIO(data)) as archive:
        member = archive.getinfo('structured_content.json')
        if member.file_size > ZIP_LIMIT:
            raise ValueError('MinerU 的结构化结果超出长度上限')
        result = json.loads(archive.read(member))
        pages = result.get('pages') if isinstance(result, dict) else None
        if not isinstance(pages, list) or not pages:
            raise ValueError('MinerU 没有返回可定位的结构化页面')
        yield result, archive


@contextmanager
def cached(cache, key):
    cache.mkdir(mode=0o700, parents=True, exist_ok=True)
    path = cache / f'{key}.json'
    fd = os.open(cache / f'{key}.lock', os.O_CREAT | os.O_RDWR, 0o600)
    with os.fdopen(fd, 'rb') as lock:
        flock(lock, LOCK_EX)
        yield path


def write_cache(path, value):
    temporary = None
    try:
        with NamedTemporaryFile(mode='w', encoding='utf-8', dir=path.parent, delete=False) as output:
            temporary = Path(output.name)
            json.dump(value, output, ensure_ascii=False)
        temporary.replace(path)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def raster_pdf(raw):
    # Request OCR on a one-page PDF to use the same explicit parse mode for
    # both uploaded images and crops, including image formats such as WebP.
    from PIL import Image, ImageOps

    if len(raw) > IMAGE_LIMIT:
        raise ValueError('待识别图像超过 20 MiB')
    try:
        with Image.open(BytesIO(raw)) as image:
            if image.width * image.height > 24_000_000:
                raise ValueError('待识别图像超过 2400 万像素')
            image = ImageOps.exif_transpose(image).convert('RGBA')
            background = Image.new('RGB', image.size, 'white')
            background.paste(image, mask=image.getchannel('A'))
            output = BytesIO()
            # Pillow otherwise derives PDF metadata from the current time.
            background.save(output, 'PDF', resolution=144, quality=95,
                            creationDate=None, modDate=None)
            if output.tell() > IMAGE_LIMIT:
                raise ValueError('待识别图像转换后超过 20 MiB')
            return output.getvalue()
    except (OSError, Image.DecompressionBombError) as error:
        raise ValueError('无法读取待识别图像，请核对原文件') from error


class MinerU:
    def __init__(self, base, tier, revision, token):
        url = urlsplit(base)
        if url.scheme not in ('http', 'https') or not url.hostname or url.username or url.password or url.query or url.fragment:
            raise ValueError('MinerU 地址须为有效的 HTTP(S) 服务地址')
        if tier not in ('flash', 'basic', 'standard', 'advanced'):
            raise ValueError('MinerU 解析层级须为 flash、basic、standard 或 advanced')
        self.base = base.rstrip('/')
        self.tier = tier
        self.revision = revision
        self.client = httpx.Client(timeout=httpx.Timeout(100, connect=10), follow_redirects=False, trust_env=False,
                                   headers={'Authorization': f'Bearer {token}'} if token else {})

    @classmethod
    def configured(cls):
        base = os.environ.get('SMART_ONTOLOGY_MINERU_URL', '').strip()
        if not base:
            return None
        return cls(base, os.environ.get('SMART_ONTOLOGY_MINERU_TIER', 'basic'),
                   os.environ.get('SMART_ONTOLOGY_MINERU_REVISION', '4.2.3'), os.environ.get('SMART_ONTOLOGY_MINERU_TOKEN'))

    def close(self):
        self.client.close()

    def parse(self, raw, suffix, cache):
        image = suffix in IMAGE_TYPES
        tier = 'flash' if image else self.tier
        mode = 'ocr' if image else 'auto'
        key = sha256(json.dumps(['source-v2', self.base, self.revision, tier, mode, suffix,
                                 sha256(raw).hexdigest()]).encode()).hexdigest()
        with cached(cache, key) as path:
            if path.is_file():
                return json.loads(path.read_text(encoding='utf-8'))
            ticket = path.with_suffix('.request')
            try:
                direct = self.recognize(raw, suffix) if image else None
                if direct is not None:
                    records, version = direct
                else:
                    data = self.download(raster_pdf(raw) if image else raw, tier, mode, ticket)
                    records, version = self.normalize(data, cache, image)
            except (BadZipFile, KeyError, TypeError, json.JSONDecodeError) as error:
                raise ValueError('MinerU 返回了无法读取的解析结果，请核对服务和 API 版本') from error
            result = {'key': key[:16], 'version': version, 'records': records}
            write_cache(path, result)
            ticket.unlink(missing_ok=True)
            return result

    def recognize(self, raw, suffix):
        if len(raw) > IMAGE_LIMIT:
            raise ValueError('待识别图像超过 20 MiB')
        try:
            with self.client.stream('POST', f'{self.base}/v1/smart-ontology/image-ocr',
                                    content=raw, headers={'Content-Type': IMAGE_TYPES[suffix]}) as response:
                if response.status_code == 404:
                    return None  # A stock MinerU File Parse wrapper supports the PDF fallback.
                if response.status_code != 200:
                    raise ValueError(f'MinerU 图像识别失败（HTTP {response.status_code}）')
                result = json.loads(self.read_response(response))
        except httpx.HTTPError as error:
            raise ValueError('无法读取 MinerU 图像识别服务响应') from error
        version = result['version']
        rows = [{'page': 1, 'block': index, 'bbox': rectangle(row['bbox']), 'text': row['text'], 'origin': 'ocr'}
                for index, row in enumerate(result['records'], 1) if isinstance(row['text'], str) and row['text'].strip()]
        return rows, version

    def download(self, raw, tier, mode, ticket):
        url = f'{self.base}/v1/file_parse'
        request_id = ticket.read_text(encoding='utf-8') if ticket.is_file() else ''
        if not re.fullmatch(r'so_[a-f0-9]{32}', request_id):
            request_id = 'so_' + uuid4().hex
            ticket.write_text(request_id, encoding='utf-8')
        deadline = monotonic() + 300
        try:
            with self.client.stream('POST', url, files={'file': ('source.pdf', raw, 'application/pdf')},
                                    data={'tier': tier, 'ocr_mode': mode, 'request_id': request_id,
                                          'output_formats': 'default', 'wait_timeout': '45'}) as response:
                if response.status_code == 200:
                    return self.read_response(response)
                if response.status_code != 202:
                    finished = False
                    if response.status_code == 502:
                        response.read()
                        finished = response.json().get('status') in ('failed', 'canceled')
                    if finished or response.status_code not in (408, 502, 503, 504):
                        ticket.unlink(missing_ok=True)
                    raise ValueError(f'MinerU 提交材料失败（HTTP {response.status_code}）')
            status_path = f'{url}/{request_id}'
            while monotonic() < deadline:
                reply = self.client.get(status_path)
                if reply.status_code != 200:
                    if reply.status_code == 404:
                        ticket.unlink(missing_ok=True)
                    raise ValueError(f'MinerU 查询失败（HTTP {reply.status_code}）')
                state = reply.json().get('status')
                if state == 'completed':
                    with self.client.stream('GET', f'{status_path}/result') as response:
                        if response.status_code != 200:
                            raise ValueError(f'MinerU 下载解析结果失败（HTTP {response.status_code}）')
                        return self.read_response(response)
                if state not in ACTIVE_STATES:
                    ticket.unlink(missing_ok=True)
                    raise ValueError(f'MinerU 解析失败（{state if state in {"failed", "canceled", "submission_unknown"} else "状态未知"}）')
                sleep(2)
        except (httpx.HTTPError, json.JSONDecodeError) as error:
            raise ValueError('无法读取 MinerU 解析服务响应，请检查服务地址和运行状态') from error
        raise ValueError('MinerU 解析超时，重新运行可继续读取原解析任务')

    @staticmethod
    def read_response(response):
        chunks = bytearray()
        for part in response.iter_bytes():
            chunks.extend(part)
            if len(chunks) > ZIP_LIMIT:
                raise ValueError('MinerU 返回的结果包超过 64 MiB')
        return bytes(chunks)

    def normalize(self, data, cache, image):
        records = []
        with bundle(data) as (result, archive):
            version = result.get('metadata', {}).get('producer', {}).get('version') or self.revision
            parse_mode = result.get('extensions', {}).get('mineru', {}).get('parse_mode')
            origin = 'ocr' if image or parse_mode == 'ocr' else 'parsed'
            for page in result['pages']:
                index = page.get('page_idx')
                if type(index) is not int or index < 0 or not isinstance(page.get('blocks'), list):
                    raise ValueError('MinerU 返回的页码或区块无效')
                for block_index, block in enumerate(page['blocks'], 1):
                    content = block.get('content')
                    area = rectangle(block.get('bbox'))
                    row = {'page': index + 1, 'block': block_index, 'bbox': area}
                    if block.get('type') in VISUAL_BLOCKS:
                        labels = []
                        for path in (() if image else dict.fromkeys(image_paths(block))):
                            suffix = PurePosixPath(path).suffix.lower()
                            if not path.startswith('images/') or '..' in PurePosixPath(path).parts or suffix not in IMAGE_TYPES:
                                continue
                            if path not in archive.NameToInfo:
                                continue
                            info = archive.getinfo(path)
                            if info.file_size > IMAGE_LIMIT:
                                raise ValueError('MinerU 导出的插图超过 20 MiB')
                            crop = self.parse(archive.read(info), suffix, cache)
                            labels.extend(item['text'] for item in crop['records'] if item['text'])
                        if not image:
                            records.append({**row, 'text': '\n'.join(labels), 'origin': 'ocr-image'})
                        # The figure body in structured_content can be a Markdown
                        # image reference. Captions and footnotes remain prose.
                        content = block.get('captions', []) + block.get('footnotes', [])
                    if isinstance(content, str) and content.lstrip().startswith('<table'):
                        content = {'html': content}
                    if content_text := text(content):
                        records.append({**row, 'text': content_text, 'origin': origin})
            return records, version
