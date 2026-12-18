# Copyright (C) 2025 Intel Corporation
# SPDX-License-Identifier: Apache-2.0
from log_security import (
    configure_logging,
    install_stream_redaction,
    new_error_id,
)

install_stream_redaction()
logger = configure_logging("ucet.backend")

from fastapi import BackgroundTasks, FastAPI, HTTPException, File, UploadFile
from pydantic import BaseModel
from pathlib import Path
import os
import re
import shutil
import glob
from generate_caption import generate_dynamic_caption
from generate_image_embedding import generate_image_embedding
from fastapi.responses import FileResponse, JSONResponse
from generate_pptx import create_pptx
from generate_pptx import create_pptx
from upload_security.pdf_sandbox import extract_pdf_in_sandbox
from starlette.background import BackgroundTask
import tempfile
from PIL import Image
import uuid
from typing import Dict
import json
import re
import time

# Maximum accepted request body size, in bytes (T11: oversized content).
MAX_REQUEST_BODY_BYTES = int(os.environ.get("MAX_REQUEST_BODY_BYTES", 50 * 1024 * 1024))


class MaxBodySizeMiddleware:
    """Rejects oversized request bodies before any parser or generator sees them."""

    def __init__(self, app, max_body_size: int):
        self.app = app
        self.max_body_size = max_body_size

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        headers = dict(scope.get("headers") or [])
        content_length = headers.get(b"content-length")
        if content_length is not None:
            try:
                if int(content_length) > self.max_body_size:
                    response = JSONResponse(
                        {"detail": "Request body exceeds the maximum allowed size."},
                        status_code=413,
                    )
                    await response(scope, receive, send)
                    return
            except ValueError:
                pass

        total_size = 0

        async def guarded_receive():
            nonlocal total_size
            message = await receive()
            if message["type"] == "http.request":
                total_size += len(message.get("body", b"") or b"")
                if total_size > self.max_body_size:
                    raise HTTPException(
                        status_code=413,
                        detail="Request body exceeds the maximum allowed size.",
                    )
            return message

        await self.app(scope, guarded_receive, send)


app = FastAPI()
app.add_middleware(MaxBodySizeMiddleware, max_body_size=MAX_REQUEST_BODY_BYTES)

# Get the root directory of the project dynamically
BASE_DIR = Path(__file__).resolve().parent
OUTPUT_DIR = BASE_DIR / "images"
OUTPUT_DIR.mkdir(parents=True, exist_ok=True)

# --- T9 mitigation: upload size/type/page/dimension/time/quota limits ---
# All limits are env-tunable so deployments can adjust without code changes.
MAX_UPLOAD_BYTES = int(os.environ.get("UCET_MAX_UPLOAD_BYTES", 50 * 1024 * 1024))
MAX_PDF_PAGES = int(os.environ.get("UCET_MAX_PDF_PAGES", 500))
MAX_IMAGE_PIXELS = int(os.environ.get("UCET_MAX_IMAGE_PIXELS", 40_000_000))
MAX_PROCESSING_SECONDS = int(os.environ.get("UCET_MAX_PROCESSING_SECONDS", 300))
RESULT_RETENTION_SECONDS = int(os.environ.get("UCET_RESULT_RETENTION_SECONDS", 3600))
UPLOAD_DIR_QUOTA_BYTES = int(os.environ.get("UCET_UPLOAD_DIR_QUOTA_BYTES", 500 * 1024 * 1024))
# Disabled (0) by default: RLIMIT_AS caps virtual address space, which NumPy/
# BLAS (used by imagehash) can reserve far beyond actual physical usage,
# causing spurious allocation failures unrelated to any real attack. Prefer an
# OS-level cgroup/container RSS limit for robust memory quotas; set this only
# if you've verified it against your deployment's BLAS/threading behavior.
PARSER_MEMORY_LIMIT_BYTES = int(os.environ.get("UCET_PARSER_MEMORY_LIMIT_BYTES", 0))
# Disabled (0) by default: RLIMIT_CPU counts CPU-seconds summed across all of a
# process's threads, so multi-threaded BLAS (used by imagehash/numpy) can trip
# it well before the wall-clock deadline below is reached. The wall-clock
# proc.join(timeout)+terminate/kill in _extract_pdf_in_sandbox is the primary,
# thread-count-independent enforcement; set this only as additional defense-in-
# depth once verified against your deployment's BLAS threading behavior.
PARSER_CPU_SECONDS_LIMIT = int(os.environ.get("UCET_PARSER_CPU_SECONDS_LIMIT", 0))
PDF_MAGIC_BYTES = b"%PDF-"
UPLOAD_CHUNK_BYTES = 1024 * 1024
JOB_ID_PATTERN = re.compile(r"^[0-9a-fA-F-]{36}$")

# Applies to every PIL.Image user in this process (generate_caption,
# generate_image_embedding) since they import the same PIL.Image module object.
Image.MAX_IMAGE_PIXELS = MAX_IMAGE_PIXELS

# Dedicated directory (not the shared OS temp dir) so quota checks and TTL
# cleanup only ever touch files this service itself created.
UPLOAD_TMP_DIR = Path(tempfile.gettempdir()) / "ucet_uploads"
UPLOAD_TMP_DIR.mkdir(parents=True, exist_ok=True)


def _cleanup_stale_upload_files():
    """Best-effort removal of upload/result artifacts past their retention window."""
    now = time.time()
    try:
        for entry in UPLOAD_TMP_DIR.iterdir():
            try:
                if now - entry.stat().st_mtime > RESULT_RETENTION_SECONDS:
                    entry.unlink(missing_ok=True)
            except OSError:
                continue
    except OSError as e:
        logger.warning("Failed to scan upload directory for cleanup: %s", type(e).__name__)


def _upload_dir_size_bytes() -> int:
    total = 0
    try:
        for entry in UPLOAD_TMP_DIR.iterdir():
            try:
                total += entry.stat().st_size
            except OSError:
                continue
    except OSError:
        pass
    return total


def _extract_pdf_in_sandbox(pdf_path: str) -> Dict:
    return extract_pdf_in_sandbox(
        pdf_path,
        max_pages=MAX_PDF_PAGES,
        max_image_pixels=MAX_IMAGE_PIXELS,
        max_seconds=MAX_PROCESSING_SECONDS,
        cpu_seconds_limit=PARSER_CPU_SECONDS_LIMIT,
        memory_limit_bytes=PARSER_MEMORY_LIMIT_BYTES,
    )


def process_pdf_to_file(job_id: str, pdf_path: str, filename: str):
    result_path = UPLOAD_TMP_DIR / f"{job_id}.json"
    try:
        logger.info("Processing job %s", job_id)
        extracted = _extract_pdf_in_sandbox(pdf_path)

        image_data = []
        for raw_image in extracted["images"]:
            image_bytes = bytes.fromhex(raw_image["image_bytes"])
            try:
                caption = generate_dynamic_caption(image_bytes)
                if caption is not None:
                    embedding = generate_image_embedding(image_bytes)
                    image_data.append(
                        {
                            "filename": raw_image["filename"],
                            "embedding": embedding,
                            "order": len(image_data) + 1,
                            "image_bytes": raw_image["image_bytes"],
                        }
                    )
            except Exception as e:
                logger.error(
                    "Error processing image %s in job %s: %s",
                    raw_image["filename"],
                    job_id,
                    type(e).__name__,
                )

        response_data = {
            "name": filename,
            "details": f"Extracted {len(image_data)} images from the PDF.",
            "images": image_data,
            "text": extracted["text"],
        }
    except TimeoutError as e:
        logger.warning("Job %s timed out", job_id)
        response_data = {"name": filename, "details": str(e), "images": [], "text": [], "error": True}
    except Exception:
        logger.error("Error in processing pdf job_id %s", job_id, exc_info=True)
        response_data = {
            "name": filename,
            "details": "Failed to process the uploaded file.",
            "images": [],
            "text": [],
            "error": True,
        }

    # Write-then-rename so /result never reads a partially written file.
    partial_path = UPLOAD_TMP_DIR / f"{job_id}.json.part"
    try:
        with open(partial_path, "w") as f:
            json.dump(response_data, f)
        os.replace(partial_path, result_path)
    except OSError as e:
        logger.warning("Failed to write result for job %s: %s", job_id, type(e).__name__)
        partial_path.unlink(missing_ok=True)

    try:
        if os.path.exists(pdf_path):
            os.remove(pdf_path)
    except Exception as cleanup_err:
        logger.warning(
            "Failed to remove temporary PDF for job %s: %s", job_id, type(cleanup_err).__name__
        )


class _UploadTooLarge(Exception):
    pass


class UploadSizeLimitMiddleware:
    """Rejects oversized /upload bodies before Starlette's multipart parser spools
    them to disk. Checks the declared Content-Length first, then counts the bytes
    actually received so chunked requests (no Content-Length) can't bypass it."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http" or scope["method"] != "POST" or scope["path"] != "/upload":
            await self.app(scope, receive, send)
            return

        body = json.dumps(
            {"detail": f"File exceeds the maximum allowed size of {MAX_UPLOAD_BYTES} bytes."}
        ).encode()

        async def send_too_large():
            await send(
                {
                    "type": "http.response.start",
                    "status": 413,
                    "headers": [
                        (b"content-type", b"application/json"),
                        (b"content-length", str(len(body)).encode()),
                    ],
                }
            )
            await send({"type": "http.response.body", "body": body})

        for name, value in scope["headers"]:
            if name == b"content-length":
                try:
                    if int(value) > MAX_UPLOAD_BYTES:
                        await send_too_large()
                        return
                except ValueError:
                    pass
                break

        received = 0
        exceeded = False
        responded = False

        async def limited_receive():
            nonlocal received, exceeded
            message = await receive()
            if message["type"] == "http.request":
                received += len(message.get("body", b""))
                if received > MAX_UPLOAD_BYTES:
                    exceeded = True
                    raise _UploadTooLarge()
            return message

        async def limited_send(message):
            nonlocal responded
            if exceeded:
                # The app's own error response (FastAPI turns the aborted parse into a 400) is replaced.
                if not responded:
                    responded = True
                    await send_too_large()
                return
            await send(message)

        try:
            await self.app(scope, limited_receive, limited_send)
        except _UploadTooLarge:
            if not responded:
                await send_too_large()
        except Exception:
            if exceeded and not responded:
                await send_too_large()
            else:
                raise


app.add_middleware(UploadSizeLimitMiddleware)


@app.post("/upload")
async def upload_file(
    file: UploadFile = File(...), background_tasks: BackgroundTasks = None
):
    if not file.filename or not file.filename.lower().endswith(".pdf"):
        raise HTTPException(status_code=415, detail="Only PDF files are accepted.")

    _cleanup_stale_upload_files()
    if _upload_dir_size_bytes() >= UPLOAD_DIR_QUOTA_BYTES:
        raise HTTPException(
            status_code=503,
            detail="Server is temporarily out of upload capacity. Please try again later.",
        )

    job_id = str(uuid.uuid4())
    tmp_path = UPLOAD_TMP_DIR / f"{job_id}.pdf"

    try:
        total_bytes = 0
        header = b""
        with open(tmp_path, "wb") as buffer:
            while True:
                chunk = await file.read(UPLOAD_CHUNK_BYTES)
                if not chunk:
                    break
                total_bytes += len(chunk)
                if total_bytes > MAX_UPLOAD_BYTES:
                    raise HTTPException(
                        status_code=413,
                        detail=f"File exceeds the maximum allowed size of {MAX_UPLOAD_BYTES} bytes.",
                    )
                if len(header) < len(PDF_MAGIC_BYTES):
                    header += chunk[: len(PDF_MAGIC_BYTES) - len(header)]
                buffer.write(chunk)

        if not header.startswith(PDF_MAGIC_BYTES):
            raise HTTPException(status_code=415, detail="File does not have a valid PDF signature.")
    except HTTPException:
        tmp_path.unlink(missing_ok=True)
        raise
    except Exception:
        tmp_path.unlink(missing_ok=True)
        error_id = new_error_id()
        logger.error("Upload failed [%s]", error_id, exc_info=True)
        return JSONResponse(
            status_code=500, content={"detail": "Error uploading file.", "errorId": error_id}
        )

    # Schedule background PDF processing
    background_tasks.add_task(process_pdf_to_file, job_id, str(tmp_path), file.filename)

    return {"jobID": job_id}


@app.get("/result/{job_id}")
def get_result(job_id: str):
    if not JOB_ID_PATTERN.match(job_id):
        raise HTTPException(status_code=400, detail="Invalid job ID.")

    result_path = UPLOAD_TMP_DIR / f"{job_id}.json"
    if not result_path.exists():
        return JSONResponse(
            status_code=202, content={"message": "PDF processing not complete yet."}
        )

    with open(result_path, "r") as f:
        result = json.load(f)

    # One-shot: the frontend only ever reads a completed result once.
    try:
        result_path.unlink()
    except OSError as e:
        logger.warning("Failed to remove result file for job %s: %s", job_id, type(e).__name__)

    return result


class PPTXRequest(BaseModel):
    content: dict
    language: str | None = "en"


# Size limits guard against oversized/deeply-nested model output reaching the
# PPTX generator (T11: document and archive injection).
MAX_TITLE_LENGTH = 300
MAX_TEXT_LENGTH = 20_000
MAX_SHORT_FIELD_LENGTH = 100
MAX_SLIDES = 80
MAX_ACTIVITIES = 40
MAX_ASSESSMENT_IDEAS = 30
MAX_QUESTIONS_PER_IDEA = 50
MAX_KEY_TERMS = 150
MAX_FURTHER_READINGS = 80
MAX_LEARNING_OUTCOMES = 100
MAX_LIST_ITEMS = 100

_CONTROL_CHARS_RE = re.compile(r"[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]")
_UNSAFE_URI_SCHEME_RE = re.compile(r"(?i)\b(javascript|vbscript|data):")


def sanitize_text(value, max_length: int = MAX_TEXT_LENGTH) -> str:
    """Strip control characters and neutralize script-like URI schemes from untrusted text."""
    if not isinstance(value, str):
        return ""
    cleaned = _CONTROL_CHARS_RE.sub("", value)
    cleaned = _UNSAFE_URI_SCHEME_RE.sub("blocked-uri:", cleaned)
    return cleaned[:max_length]


def sanitize_text_list(value, max_items: int = MAX_LIST_ITEMS, max_length: int = MAX_TEXT_LENGTH):
    if not isinstance(value, list):
        return []
    return [sanitize_text(item, max_length) for item in value[:max_items] if isinstance(item, str)]


def as_dict_list(value, max_items: int):
    if not isinstance(value, list):
        return []
    return [item for item in value[:max_items] if isinstance(item, dict)]


def validate_and_transform_content(content: dict) -> dict:
    """
    Validate, size-limit, and sanitize the incoming content to match the
    expected format used in the create_pptx function.

    Treats all model/document content as untrusted: text fields are stripped of
    control characters and script-like URI schemes, and every list is capped to
    prevent oversized or deeply nested payloads.

    Args:
        content (dict): The incoming content structure.

    Returns:
        dict: The transformed content structure.
    """
    # Ensure required keys exist with default values if missing
    transformed_content = {
        "title": sanitize_text(content.get("title", ""), MAX_TITLE_LENGTH),
        "contentType": sanitize_text(content.get("contentType", "lecture"), MAX_SHORT_FIELD_LENGTH),
        "difficultyLevel": sanitize_text(
            content.get("difficultyLevel", "intermediate"), MAX_SHORT_FIELD_LENGTH
        ),
        "slides": as_dict_list(content.get("slides", []), MAX_SLIDES),
        "activities": as_dict_list(content.get("activities", []), MAX_ACTIVITIES),
        "assessmentIdeas": as_dict_list(content.get("assessmentIdeas", []), MAX_ASSESSMENT_IDEAS),
        "keyTerms": as_dict_list(content.get("keyTerms", []), MAX_KEY_TERMS),
        "furtherReadings": as_dict_list(content.get("furtherReadings", []), MAX_FURTHER_READINGS),
        "learningOutcomes": sanitize_text_list(
            content.get("learningOutcomes", []), MAX_LEARNING_OUTCOMES
        ),
    }

    # Validate slides structure
    for slide in transformed_content["slides"]:
        slide["title"] = sanitize_text(slide.get("title", ""), MAX_TITLE_LENGTH)
        slide["content"] = sanitize_text_list(slide.get("content", []))
        slide["notes"] = sanitize_text(slide.get("notes", ""))

    # Validate activities structure
    for activity in transformed_content["activities"]:
        activity["title"] = sanitize_text(activity.get("title", ""), MAX_TITLE_LENGTH)
        activity["description"] = sanitize_text(activity.get("description", ""))
        activity["type"] = sanitize_text(activity.get("type", "Exercise"), MAX_SHORT_FIELD_LENGTH)
        activity["duration"] = sanitize_text(
            activity.get("duration", "20 minutes"), MAX_SHORT_FIELD_LENGTH
        )
        activity["instructions"] = sanitize_text_list(activity.get("instructions", []))
        activity["materials"] = sanitize_text_list(activity.get("materials", []))

    # Validate assessment ideas structure
    for idea in transformed_content["assessmentIdeas"]:
        idea["type"] = sanitize_text(idea.get("type", "Assessment"), MAX_SHORT_FIELD_LENGTH)
        idea["exampleQuestions"] = as_dict_list(
            idea.get("exampleQuestions", []), MAX_QUESTIONS_PER_IDEA
        )
        for question in idea["exampleQuestions"]:
            question["question"] = sanitize_text(question.get("question", "Example question"))
            question["options"] = sanitize_text_list(question.get("options", []))
            question["correctAnswer"] = sanitize_text(question.get("correctAnswer", ""))
            question["explanation"] = sanitize_text(question.get("explanation", ""))

    # Validate key terms structure
    for term in transformed_content["keyTerms"]:
        term["term"] = sanitize_text(term.get("term", ""), MAX_TITLE_LENGTH)
        term["definition"] = sanitize_text(term.get("definition", ""))

    # Validate further readings structure
    for reading in transformed_content["furtherReadings"]:
        reading["title"] = sanitize_text(reading.get("title", ""), MAX_TITLE_LENGTH)
        reading["author"] = sanitize_text(reading.get("author", ""), MAX_TITLE_LENGTH)
        reading["readingDescription"] = sanitize_text(reading.get("readingDescription", ""))

    return transformed_content


@app.post("/generate-pptx")
async def generate_pptx(request: PPTXRequest):
    """Endpoint to generate a PowerPoint presentation."""
    # Use tempfile.gettempdir() for secure temporary directory
    dir_slide = tempfile.gettempdir()
    try:
        # Validate and transform the content
        transformed_content = validate_and_transform_content(request.content)

        # Create a temporary file for the PPTX
        with tempfile.NamedTemporaryFile(
            delete=False, suffix=".pptx", dir=dir_slide
        ) as temp_pptx_file:
            temp_pptx_path = temp_pptx_file.name

        # Generate the PPTX file
        lang = (request.language or "en").lower()
        if lang not in ["en", "id"]:
            lang = "en"
        create_pptx(transformed_content, temp_pptx_path, lang)
        logger.debug("Temporary PPTX file created: %s", os.path.basename(temp_pptx_path))

        if not os.path.exists(temp_pptx_path):
            raise HTTPException(status_code=500, detail="Failed to generate PPTX file.")

        # Define a cleanup task to delete the temporary file after serving
        async def cleanup_temp_file():
            try:
                os.remove(temp_pptx_path)
                logger.debug("Temporary PPTX file deleted")
            except Exception as e:
                logger.warning("Error deleting temporary PPTX file: %s", type(e).__name__)

        # Serve the PPTX file as a response
        return FileResponse(
            path=temp_pptx_path,
            media_type="application/vnd.openxmlformats-officedocument.presentationml.presentation",
            filename="generated_presentation.pptx",
            background=BackgroundTask(cleanup_temp_file),
        )

    except Exception:
        error_id = new_error_id()
        logger.error("PPTX generation failed [%s]", error_id, exc_info=True)
        return JSONResponse(
            status_code=500,
            content={
                "detail": "An error occurred while generating the PPTX file.",
                "errorId": error_id,
            },
        )


if __name__ == "__main__":
    import uvicorn
    import os

    # Get host and port from environment variables with defaults
    host = os.environ.get("BACKEND_HOST", "127.0.0.1")
    port = int(os.environ.get("BACKEND_PORT", 8016))

    logger.info("Starting backend server on %s:%s", host, port)
    uvicorn.run(app, host=host, port=port)
