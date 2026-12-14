# Copyright (C) 2025 Intel Corporation
# SPDX-License-Identifier: Apache-2.0
"""T9 - malicious uploaded file and parser exhaustion (SV-1, SV-2, SV-3, SV-8)."""
import os
import time
import uuid
from io import BytesIO

import fitz
import pytest
from PIL import Image

import main
from upload_security.pdf_sandbox import extract_pdf_in_sandbox


def make_pdf(pages: int = 1, images=()) -> bytes:
    doc = fitz.open()
    for index in range(pages):
        page = doc.new_page()
        page.insert_text((72, 72), f"Hello page {index}")
    for png in images:
        doc[0].insert_image(fitz.Rect(100, 100, 300, 300), stream=png)
    data = doc.tobytes()
    doc.close()
    return data


def noise_png(width: int, height: int) -> bytes:
    buffer = BytesIO()
    Image.frombytes("RGB", (width, height), os.urandom(width * height * 3)).save(buffer, "PNG")
    return buffer.getvalue()


def upload(client, data: bytes, filename: str = "doc.pdf", content_type: str = "application/pdf"):
    return client.post("/upload", files={"file": (filename, data, content_type)})


def leftover_files(upload_dir):
    return sorted(p.name for p in upload_dir.iterdir())


@pytest.mark.threat("T9", "SV-3")
@pytest.mark.parametrize("filename", ["notes.txt", "payload.exe", "doc.pdf.exe", "doc", "../../etc/passwd"])
def test_rejects_non_pdf_extension(client, upload_dir, filename):
    response = upload(client, b"%PDF-1.4 fake", filename=filename)
    assert response.status_code == 415
    assert leftover_files(upload_dir) == []


@pytest.mark.threat("T9", "SV-3")
@pytest.mark.parametrize("content", [b"MZ\x90\x00 not a pdf", b"", b"PK\x03\x04 zip polyglot", b"<html>%PDF-</html>"])
def test_rejects_wrong_signature_and_cleans_up(client, upload_dir, content):
    response = upload(client, content)
    assert response.status_code == 415
    assert leftover_files(upload_dir) == []


@pytest.mark.threat("T9", "SV-1", "SV-3")
def test_rejects_declared_oversize(client, upload_dir, monkeypatch):
    monkeypatch.setattr(main, "MAX_UPLOAD_BYTES", 2048)
    reached_endpoint = []
    monkeypatch.setattr(main, "_cleanup_stale_upload_files", lambda: reached_endpoint.append(1))
    response = upload(client, b"%PDF-" + b"A" * 4096)
    assert response.status_code == 413
    assert not reached_endpoint
    assert leftover_files(upload_dir) == []


@pytest.mark.threat("T9", "SV-1", "SV-2")
def test_rejects_chunked_oversize_without_content_length(client, upload_dir, monkeypatch):
    """Bypass attempt: no Content-Length header, body streamed in chunks."""
    monkeypatch.setattr(main, "MAX_UPLOAD_BYTES", 8192)
    reached_endpoint = []
    monkeypatch.setattr(main, "_cleanup_stale_upload_files", lambda: reached_endpoint.append(1))
    boundary = "XBOUNDARYX"
    body = (
        f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.pdf"\r\n'
        "Content-Type: application/pdf\r\n\r\n"
    ).encode() + b"%PDF-" + b"A" * 65536 + f"\r\n--{boundary}--\r\n".encode()

    def chunks():
        for start in range(0, len(body), 4096):
            yield body[start : start + 4096]

    response = client.post(
        "/upload",
        content=chunks(),
        headers={"Content-Type": f"multipart/form-data; boundary={boundary}"},
    )
    assert response.status_code == 413
    assert "content-length" not in response.request.headers
    assert not reached_endpoint
    assert leftover_files(upload_dir) == []


@pytest.mark.threat("T9", "SV-1", "SV-2")
def test_non_multipart_and_missing_file_are_rejected(client, upload_dir):
    assert client.post("/upload", json={"file": "x"}).status_code in (400, 422)
    assert client.post("/upload", data={"file": "not-a-file"}).status_code in (400, 422)
    assert client.get("/upload").status_code == 405
    assert leftover_files(upload_dir) == []


@pytest.mark.threat("T9", "SV-1", "SV-3")
def test_rejects_when_directory_quota_is_full(client, upload_dir, monkeypatch):
    (upload_dir / "existing.json").write_bytes(b"x" * 100)
    monkeypatch.setattr(main, "UPLOAD_DIR_QUOTA_BYTES", 50)
    response = upload(client, make_pdf())
    assert response.status_code == 503
    assert leftover_files(upload_dir) == ["existing.json"]


@pytest.mark.threat("T9", "SV-8")
def test_stale_artifacts_are_cleaned_up(client, upload_dir, monkeypatch):
    stale = upload_dir / "old.pdf"
    stale.write_bytes(b"stale")
    old = time.time() - 10_000
    os.utime(stale, (old, old))
    monkeypatch.setattr(main, "RESULT_RETENTION_SECONDS", 60)
    assert upload(client, b"not a pdf").status_code == 415
    assert not stale.exists()


@pytest.mark.threat("T9", "SV-1", "SV-3")
@pytest.mark.parametrize("job_id", ["not-a-uuid", "..%2f..%2fetc%2fpasswd", "%2e%2e", "a" * 37, "g" * 36])
def test_result_rejects_invalid_job_ids(client, job_id):
    assert client.get(f"/result/{job_id}").status_code in (400, 404)


@pytest.mark.threat("T9", "SV-1")
def test_valid_pdf_roundtrip_and_one_shot_result(client, upload_dir):
    response = upload(client, make_pdf(pages=2))
    assert response.status_code == 200
    job_id = response.json()["jobID"]

    result = client.get(f"/result/{job_id}")
    assert result.status_code == 200
    body = result.json()
    assert "error" not in body
    assert "Hello page 0" in body["text"][0]
    assert leftover_files(upload_dir) == []  # temp PDF and result both removed

    assert client.get(f"/result/{job_id}").status_code == 202


@pytest.mark.threat("T9", "SV-1", "SV-8")
def test_page_limit_enforced_and_service_keeps_working(client, upload_dir, monkeypatch):
    monkeypatch.setattr(main, "MAX_PDF_PAGES", 2)
    job_id = upload(client, make_pdf(pages=3)).json()["jobID"]
    body = client.get(f"/result/{job_id}").json()
    assert body["error"] is True
    assert leftover_files(upload_dir) == []

    monkeypatch.setattr(main, "MAX_PDF_PAGES", 500)
    job_id = upload(client, make_pdf(pages=1)).json()["jobID"]
    assert "error" not in client.get(f"/result/{job_id}").json()


@pytest.mark.threat("T9", "SV-2", "SV-3", "SV-8")
@pytest.mark.parametrize("content", [b"%PDF-1.4\ngarbage that is not a pdf", b"%PDF-1.7\n" + os.urandom(2048)], ids=["garbage", "random"])
def test_corrupt_pdf_yields_generic_error_without_internal_paths(client, upload_dir, content):
    job_id = upload(client, content).json()["jobID"]
    body = client.get(f"/result/{job_id}").json()
    assert body["error"] is True
    assert str(upload_dir) not in body["details"]
    assert "Traceback" not in body["details"]
    assert leftover_files(upload_dir) == []


@pytest.mark.threat("T9", "SV-2", "SV-8")
@pytest.mark.parametrize(
    "content",
    [
        b"%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 99 0 R >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF",
        make_pdf()[: len(make_pdf()) // 2],
    ],
    ids=["dangling-reference", "truncated"],
)
def test_repairable_malformed_pdf_completes_without_crash(client, upload_dir, content):
    """MuPDF repairs these on open; the job must still finish, leak nothing and clean up."""
    job_id = upload(client, content).json()["jobID"]
    response = client.get(f"/result/{job_id}")
    assert response.status_code == 200
    assert str(upload_dir) not in response.json().get("details", "")
    assert leftover_files(upload_dir) == []


@pytest.mark.threat("T9", "SV-2", "SV-3")
def test_oversized_embedded_image_is_skipped(client, upload_dir, monkeypatch):
    monkeypatch.setattr(main, "MAX_IMAGE_PIXELS", 10_000)
    job_id = upload(client, make_pdf(images=[noise_png(300, 300)])).json()["jobID"]
    body = client.get(f"/result/{job_id}").json()
    assert "error" not in body
    assert body["images"] == []
    assert leftover_files(upload_dir) == []


@pytest.mark.threat("T9", "SV-8")
def test_large_result_does_not_deadlock_sandbox(upload_dir):
    """A result bigger than the OS pipe buffer must be drained before joining the child."""
    pdf_path = upload_dir / f"{uuid.uuid4()}.pdf"
    pdf_path.write_bytes(make_pdf(images=[noise_png(512, 512)]))

    started = time.monotonic()
    result = extract_pdf_in_sandbox(
        str(pdf_path), max_pages=10, max_image_pixels=40_000_000, max_seconds=120
    )
    assert time.monotonic() - started < 100
    assert len(result["images"]) == 1
    assert len(result["images"][0]["image_bytes"]) > 500_000


@pytest.mark.threat("T9", "SV-2", "SV-8")
def test_sandbox_timeout_terminates_child(upload_dir):
    import multiprocessing as mp

    pdf_path = upload_dir / f"{uuid.uuid4()}.pdf"
    pdf_path.write_bytes(make_pdf())
    with pytest.raises(TimeoutError):
        extract_pdf_in_sandbox(str(pdf_path), max_pages=10, max_image_pixels=40_000_000, max_seconds=0)
    assert mp.active_children() == []


@pytest.mark.threat("T9", "SV-8")
def test_sandbox_reports_child_crash_quickly(upload_dir):
    started = time.monotonic()
    with pytest.raises((RuntimeError, ValueError)):
        extract_pdf_in_sandbox(
            str(upload_dir / "missing.pdf"), max_pages=10, max_image_pixels=40_000_000, max_seconds=120
        )
    assert time.monotonic() - started < 60
