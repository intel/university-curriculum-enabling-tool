# Upload Security

Upload hardening for the backend (threat T9: malicious uploaded file and parser exhaustion) and its automated tests. The tests cover security validation areas SV-1, SV-2, SV-3 and SV-8.

The tests run without model downloads. `conftest.py` replaces the caption, embedding and PPTX modules with stubs, so only the upload, PDF sandbox and result code runs.

## Layout

```text
backend/upload_security/
├── __init__.py
├── pdf_sandbox.py              # Isolated, time-boxed PDF parser used by main.py
├── conftest.py                 # Stubs, fixtures, threat ID recording
├── test_upload_security.py     # Tests
├── pytest.ini                  # Markers and JUnit format
├── requirements-test.txt       # Test dependencies
└── README.md
```

`pdf_sandbox.py` is production code: `main.py` imports it. Keep its module-level imports to the standard library, because the parser child process re-imports it on every upload.

## Run the tests

From the repository root:

```bash
python3 -m venv /tmp/ucet-test-venv
/tmp/ucet-test-venv/bin/pip install fastapi==0.115.11 PyMuPDF==1.26.4 Pillow imagehash==4.3.2 python-multipart==0.0.32 httpx pytest
cd backend/upload_security
/tmp/ucet-test-venv/bin/python -m pytest -v
```

`requirements-test.txt` installs the full backend requirements, including `torch` and `transformers`. The command above installs only what the tests need.

Run one group or one test:

```bash
/tmp/ucet-test-venv/bin/python -m pytest -k chunked
/tmp/ucet-test-venv/bin/python -m pytest -m threat -v
```

## What is tested

| Test | Threat / validation | Checks |
| --- | --- | --- |
| `test_rejects_non_pdf_extension` | T9, SV-3 | Non-PDF names are rejected with 415 and leave no files. |
| `test_rejects_wrong_signature_and_cleans_up` | T9, SV-3 | Files without the `%PDF-` signature are rejected with 415 and removed. |
| `test_rejects_declared_oversize` | T9, SV-1, SV-3 | An oversized `Content-Length` returns 413 before the endpoint runs. |
| `test_rejects_chunked_oversize_without_content_length` | T9, SV-1, SV-2 | A chunked body with no `Content-Length` returns 413 before the endpoint runs. |
| `test_non_multipart_and_missing_file_are_rejected` | T9, SV-1, SV-2 | Wrong content types, missing file fields and wrong methods are rejected. |
| `test_rejects_when_directory_quota_is_full` | T9, SV-1, SV-3 | A full upload directory returns 503. |
| `test_stale_artifacts_are_cleaned_up` | T9, SV-8 | Files past the retention window are removed. |
| `test_result_rejects_invalid_job_ids` | T9, SV-1, SV-3 | Malformed or traversal-style job IDs are rejected. |
| `test_valid_pdf_roundtrip_and_one_shot_result` | T9, SV-1 | A valid PDF is processed, the result is read once, and nothing is left behind. |
| `test_page_limit_enforced_and_service_keeps_working` | T9, SV-1, SV-8 | A PDF over the page limit fails, and the next upload still works. |
| `test_corrupt_pdf_yields_generic_error_without_internal_paths` | T9, SV-2, SV-3, SV-8 | Corrupt PDFs return a generic error with no paths or tracebacks. |
| `test_repairable_malformed_pdf_completes_without_crash` | T9, SV-2, SV-8 | PDFs that MuPDF repairs finish and clean up. |
| `test_oversized_embedded_image_is_skipped` | T9, SV-2, SV-3 | Embedded images over the pixel limit are skipped. |
| `test_large_result_does_not_deadlock_sandbox` | T9, SV-8 | A result larger than the pipe buffer is returned without waiting for the timeout. |
| `test_sandbox_timeout_terminates_child` | T9, SV-2, SV-8 | The parser process is terminated on timeout. |
| `test_sandbox_reports_child_crash_quickly` | T9, SV-8 | A crashed parser is reported without waiting for the timeout. |

## Collect evidence

Each test carries a `@pytest.mark.threat(...)` marker. `conftest.py` copies the IDs into the JUnit XML as a `threat_ids` property.

```bash
cd backend/upload_security
mkdir -p evidence
/tmp/ucet-test-venv/bin/python -m pytest -v --junitxml=evidence/t9-evidence.xml | tee evidence/t9-evidence.log
```

List the tests with their threat IDs:

```bash
grep -o ' name="test_[^"]*"\|threat_ids" value="[^"]*"' evidence/t9-evidence.xml | paste - -
```

`evidence/` is ignored by Git. Archive the files together with the commit hash (`git rev-parse HEAD`) and repeat the run after any code, configuration or dependency change.

## Limits used by the tests

The tests override the limits through the `main` module, so no environment variables are needed. The service reads these variables at startup:

| Variable | Default | Purpose |
| --- | --- | --- |
| `UCET_MAX_UPLOAD_BYTES` | 50 MiB | Maximum upload size |
| `UCET_MAX_PDF_PAGES` | 500 | Maximum PDF page count |
| `UCET_MAX_IMAGE_PIXELS` | 40,000,000 | Maximum pixels per embedded image |
| `UCET_MAX_PROCESSING_SECONDS` | 300 | Parser wall-clock timeout |
| `UCET_RESULT_RETENTION_SECONDS` | 3600 | Age after which temporary files are removed |
| `UCET_UPLOAD_DIR_QUOTA_BYTES` | 500 MiB | Upload directory quota |
| `UCET_PARSER_MEMORY_LIMIT_BYTES` | 0 (off) | Parser address-space limit |
| `UCET_PARSER_CPU_SECONDS_LIMIT` | 0 (off) | Parser CPU-time limit |

## Not covered

- The frontend upload handler has no automated tests. Check it manually with `curl` against `/api/sources/upload`.
- Fuzzing (SV-2), network checks (SV-5) and trust-boundary tests (SV-7) need separate evidence.

*Other names and brands may be claimed as the property of others.*
