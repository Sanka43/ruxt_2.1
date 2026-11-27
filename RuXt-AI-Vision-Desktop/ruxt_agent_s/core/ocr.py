"""Windows built-in OCR (Windows.Media.Ocr) wrapper.

Offline, CPU only, no model download. Needs the pure-python `winrt-*` projection
packages (see requirements.txt). Every failure path degrades to "no OCR lines" so
the grounder keeps working with UIA + visual heuristics alone.
"""
import asyncio
import io
import logging
import sys
import threading
from dataclasses import dataclass
from typing import List, Optional, Tuple

from PIL import Image

logger = logging.getLogger("ruxt_agent_s.ocr")


@dataclass
class OcrLine:
    text: str
    bbox: Tuple[int, int, int, int]  # (x1, y1, x2, y2) in the pixel space of the image passed in


class WindowsOcr:
    def __init__(self) -> None:
        self._engine = None
        self._modules = None
        self._unavailable = sys.platform != "win32"

    @property
    def available(self) -> bool:
        if self._unavailable:
            return False
        self._ensure_engine()
        return not self._unavailable

    def _ensure_engine(self) -> None:
        if self._engine is not None or self._unavailable:
            return
        try:
            from winrt.windows.graphics.imaging import BitmapDecoder
            from winrt.windows.media.ocr import OcrEngine
            from winrt.windows.storage.streams import DataWriter, InMemoryRandomAccessStream

            engine = OcrEngine.try_create_from_user_profile_languages()
            if engine is None:
                raise RuntimeError("no Windows OCR language pack installed")
            self._modules = (BitmapDecoder, DataWriter, InMemoryRandomAccessStream)
            self._engine = engine
        except Exception as ex:
            logger.info(f"Windows OCR unavailable, falling back to UIA/visual only: {ex}")
            self._unavailable = True

    def recognize(self, image: Image.Image) -> List[OcrLine]:
        """Returns recognized text lines, or [] when OCR is unavailable or fails."""
        if not self.available:
            return []
        try:
            return self._run(self._recognize_async(image))
        except Exception as ex:
            logger.warning(f"Windows OCR failed: {ex}")
            return []

    @staticmethod
    def _run(coro):
        """Runs a coroutine from sync code, even if an event loop is already running here."""
        try:
            asyncio.get_running_loop()
        except RuntimeError:
            return asyncio.run(coro)
        box: dict = {}

        def worker() -> None:
            try:
                box["value"] = asyncio.run(coro)
            except Exception as ex:  # surfaced to the caller below
                box["error"] = ex

        t = threading.Thread(target=worker, daemon=True)
        t.start()
        t.join()
        if "error" in box:
            raise box["error"]
        return box["value"]

    async def _recognize_async(self, image: Image.Image) -> List[OcrLine]:
        BitmapDecoder, DataWriter, InMemoryRandomAccessStream = self._modules

        engine = self._engine
        max_dim = int(getattr(engine, "max_image_dimension", 0) or 0)
        work = image.convert("RGB")
        scale = 1.0
        if max_dim and max(work.size) > max_dim:
            scale = max_dim / max(work.size)
            work = work.resize((max(1, int(work.width * scale)), max(1, int(work.height * scale))))

        buf = io.BytesIO()
        work.save(buf, format="PNG")

        stream = InMemoryRandomAccessStream()
        writer = DataWriter(stream)
        writer.write_bytes(buf.getvalue())
        await writer.store_async()
        await writer.flush_async()
        writer.detach_stream()
        stream.seek(0)

        decoder = await BitmapDecoder.create_async(stream)
        bitmap = await decoder.get_software_bitmap_async()
        result = await engine.recognize_async(bitmap)

        lines: List[OcrLine] = []
        for line in result.lines:
            words = list(line.words)
            text = " ".join(w.text for w in words).strip()
            if not text or not words:
                continue
            x1 = min(w.bounding_rect.x for w in words)
            y1 = min(w.bounding_rect.y for w in words)
            x2 = max(w.bounding_rect.x + w.bounding_rect.width for w in words)
            y2 = max(w.bounding_rect.y + w.bounding_rect.height for w in words)
            lines.append(OcrLine(
                text=text,
                bbox=(int(x1 / scale), int(y1 / scale), int(x2 / scale), int(y2 / scale)),
            ))
        return lines


_shared: Optional[WindowsOcr] = None


def get_windows_ocr() -> WindowsOcr:
    global _shared
    if _shared is None:
        _shared = WindowsOcr()
    return _shared
