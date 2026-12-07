# Copyright (C) 2025 Intel Corporation
# SPDX-License-Identifier: Apache-2.0
"""Isolated, time-boxed PDF parsing for untrusted uploads (threat T9).

Deliberately free of heavy imports (torch/transformers): with the ``spawn``
start method the child re-imports this module, so anything imported at module
level here is loaded once per upload.
"""
import multiprocessing as mp
import queue
import time
from typing import Dict


def pdf_extract_worker(pdf_path, max_pages, max_image_pixels, cpu_seconds_limit, memory_limit_bytes, result_queue):
    """Runs in an isolated subprocess: parses an untrusted PDF and only extracts
    raw text/images. Caption/embedding generation happens back in the parent so
    the (already-loaded) ML models are never duplicated per upload."""
    try:
        try:
            import resource

            if cpu_seconds_limit:
                resource.setrlimit(resource.RLIMIT_CPU, (cpu_seconds_limit, cpu_seconds_limit))
            if memory_limit_bytes:
                resource.setrlimit(resource.RLIMIT_AS, (memory_limit_bytes, memory_limit_bytes))
        except (ImportError, ValueError, OSError):
            pass  # rlimits unsupported on this platform (e.g. Windows)

        import warnings
        from io import BytesIO

        import fitz as _fitz
        import imagehash as _imagehash
        from PIL import Image as _PILImage

        _PILImage.MAX_IMAGE_PIXELS = max_image_pixels
        warnings.simplefilter("error", _PILImage.DecompressionBombWarning)

        pdf_file = _fitz.open(pdf_path)
        if pdf_file.page_count > max_pages:
            result_queue.put({"error": f"PDF exceeds the maximum allowed page count ({max_pages})."})
            return

        extracted_text = []
        image_data = []
        image_order = 1
        seen_hashes = set()

        for page_index in range(pdf_file.page_count):
            page = pdf_file.load_page(page_index)
            extracted_text.append(page.get_text())

            for image_index, img in enumerate(page.get_images(full=True), start=1):
                base_image = pdf_file.extract_image(img[0])
                image_bytes = base_image["image"]
                image_ext = base_image["ext"]

                try:
                    pil_img = _PILImage.open(BytesIO(image_bytes))
                    pil_img.load()
                except Exception as img_err:
                    print(f"Skipping unreadable/oversized embedded image on page {page_index + 1}: {img_err}")
                    continue

                phash = str(_imagehash.phash(pil_img))
                if phash in seen_hashes:
                    continue
                seen_hashes.add(phash)

                image_data.append(
                    {
                        "filename": f"image{page_index + 1}_{image_index}.{image_ext}",
                        "order": image_order,
                        "image_bytes": image_bytes.hex(),
                    }
                )
                image_order += 1

        result_queue.put({"text": extracted_text, "images": image_data})
    except Exception as e:
        try:
            result_queue.put({"error": str(e)})
        except Exception:
            pass


def _stop_process(proc) -> None:
    proc.join(2)
    if proc.is_alive():
        proc.terminate()
        proc.join(5)
    if proc.is_alive():
        proc.kill()
        proc.join()


def extract_pdf_in_sandbox(
    pdf_path: str,
    max_pages: int,
    max_image_pixels: int,
    max_seconds: int,
    cpu_seconds_limit: int = 0,
    memory_limit_bytes: int = 0,
) -> Dict:
    """Parses the PDF in a subprocess with a hard wall-clock timeout so one
    malicious upload can't exhaust or hang the API process.

    The result is read from the queue *before* joining the child: a child that
    has queued a large payload does not exit until the parent drains the pipe,
    so joining first would deadlock until the timeout."""
    ctx = mp.get_context("spawn")
    result_queue = ctx.Queue()
    proc = ctx.Process(
        target=pdf_extract_worker,
        args=(pdf_path, max_pages, max_image_pixels, cpu_seconds_limit, memory_limit_bytes, result_queue),
        daemon=True,
    )
    proc.start()

    deadline = time.monotonic() + max_seconds
    result = None
    try:
        while result is None:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError(f"Processing exceeded the {max_seconds}s time limit.")
            try:
                result = result_queue.get(timeout=min(1.0, remaining))
            except queue.Empty:
                if proc.is_alive():
                    continue
                # Child exited: drain once more in case the result raced the exit check.
                try:
                    result = result_queue.get(timeout=1)
                except queue.Empty:
                    raise RuntimeError(f"PDF parser exited unexpectedly (exit code {proc.exitcode}).")
    finally:
        _stop_process(proc)
        result_queue.close()
        result_queue.cancel_join_thread()

    if "error" in result:
        raise ValueError(result["error"])
    return result
