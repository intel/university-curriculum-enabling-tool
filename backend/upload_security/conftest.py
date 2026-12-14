# Copyright (C) 2025 Intel Corporation
# SPDX-License-Identifier: Apache-2.0
import sys
import types
from pathlib import Path

import pytest

BACKEND_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND_DIR))

# The ML/pptx modules download models or are irrelevant to upload hardening, so
# they are replaced before main.py imports them.
_caption = types.ModuleType("generate_caption")
_caption.generate_dynamic_caption = lambda image_bytes: "caption"
_embedding = types.ModuleType("generate_image_embedding")
_embedding.generate_image_embedding = lambda image_bytes: [0.0]
_pptx = types.ModuleType("generate_pptx")
_pptx.create_pptx = lambda *args, **kwargs: None
sys.modules.setdefault("generate_caption", _caption)
sys.modules.setdefault("generate_image_embedding", _embedding)
sys.modules.setdefault("generate_pptx", _pptx)


@pytest.fixture(autouse=True)
def _record_threat_ids(request, record_property):
    """Copies @pytest.mark.threat IDs into the JUnit XML so results map to threats."""
    for marker in request.node.iter_markers("threat"):
        record_property("threat_ids", ",".join(marker.args))


@pytest.fixture
def upload_dir(tmp_path, monkeypatch):
    import main

    directory = tmp_path / "ucet_uploads"
    directory.mkdir()
    monkeypatch.setattr(main, "UPLOAD_TMP_DIR", directory)
    return directory


@pytest.fixture
def client(upload_dir):
    from fastapi.testclient import TestClient

    import main

    with TestClient(main.app) as test_client:
        yield test_client
