"""File Parse service with a layout-independent endpoint for OCR on figures."""
from functools import cache
from importlib.metadata import version
from io import BytesIO
import os
from pathlib import Path
from threading import Lock

from docvortex.image import decode_image
from fastapi import HTTPException, Request
from mineru.kit.file_parse.app import create_app
from mineru.kit.file_parse.settings import FileParseSettings
from mineru.model.ocr.pp_ocr_v6_onnx import PPOCRv6ONNX
from mineru.model.registry import MINERU_4_MODELS_ONNX
from PIL import Image
from starlette.concurrency import run_in_threadpool
import uvicorn


app = create_app(FileParseSettings(
    api_url=os.environ.get('MINERU_UPSTREAM_URL', 'http://127.0.0.1:8000'),
    state_dir=Path(os.environ['MINERU_WRAPPER_STATE']) if 'MINERU_WRAPPER_STATE' in os.environ else None,
    retention_seconds=3600,
))
inference = Lock()


@cache
def ocr_model():
    return PPOCRv6ONNX(
        det_model_path=str(MINERU_4_MODELS_ONNX.ocr_det.ensure()),
        rec_model_path=str(MINERU_4_MODELS_ONNX.ocr_rec.ensure()),
        device='cpu', intra_op_num_threads=4,
    )


def recognize(raw):
    try:
        with Image.open(BytesIO(raw)) as header:
            if header.width * header.height > 24_000_000:
                raise HTTPException(413, 'Image exceeds 24 megapixels')
        image = decode_image(raw, color=True, apply_orientation=True)
    except (OSError, ValueError, Image.DecompressionBombError) as error:
        raise HTTPException(422, 'Unreadable image') from error
    if image is None:
        raise HTTPException(422, 'Unreadable image')
    height, width = image.shape[:2]
    with inference:
        lines = ocr_model().ocr(image)[0] or []
    records = []
    for points, (text, _) in lines:
        xs, ys = zip(*points)
        bbox = [round(float(value) / dimension, 4) for value, dimension in (
            (min(xs), width), (min(ys), height), (max(xs), width), (max(ys), height),
        )]
        records.append(dict(text=text, bbox=bbox))
    return dict(version=version('mineru'), records=records)


@app.post('/v1/smart-ontology/image-ocr')
async def image_ocr(request: Request):
    raw = bytearray()
    async for chunk in request.stream():
        if len(raw) + len(chunk) > 20 * 1024 * 1024:
            raise HTTPException(413, 'Image exceeds 20 MiB')
        raw.extend(chunk)
    return await run_in_threadpool(recognize, bytes(raw))


if __name__ == '__main__':
    uvicorn.run(app, host=os.environ.get('MINERU_WRAPPER_HOST', '127.0.0.1'),
                port=int(os.environ.get('MINERU_WRAPPER_PORT', '8003')))
