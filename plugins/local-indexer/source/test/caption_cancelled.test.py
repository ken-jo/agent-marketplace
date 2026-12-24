"""Stopping the plugin while the images of a document are described.

The real openai SDK sends each request to a fake plugin, and the real
``index_file`` decides what is saved. Only the PDF text and its extracted
images are given.
"""

from __future__ import annotations

import importlib
import json
import sqlite3
import sys
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Callable, Dict

import pytest

_SOURCE_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(_SOURCE_DIR / "worker"))
sys.path.insert(0, str(_SOURCE_DIR))

from local_indexer import LocalIndexer  # noqa: E402
from stdio_control import PeerClosed  # noqa: E402
from stdio_egress import EgressRelay  # noqa: E402


def _answer_499(reason: str) -> Callable[..., Dict[str, Any]]:
    return lambda *_args: {
        "status": 499,
        "headers": {"content-type": "application/json"},
        "body": json.dumps({"error": "egress-denied", "reason": reason, "terminal": True}),
    }


def _channel_closed(*_args: Any) -> Dict[str, Any]:
    raise PeerClosed("worker control channel closed (shutdown)")


def _indexer(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, answer: Callable[..., Any], text: str) -> tuple[LocalIndexer, Path]:
    image = tmp_path / "page.png"
    image.write_bytes(b"\x89PNG\r\n\x1a\n" + b"\x00" * 32)
    pdf = tmp_path / "scan.pdf"
    pdf.write_bytes(b"%PDF-1.4\n")
    indexer = LocalIndexer(
        workspace=str(tmp_path / "workspace"),
        sqlite_path=str(tmp_path / "fts5.sqlite"),
        lance_path=str(tmp_path / "vectors.lance"),
        openai_api_key=None,
        vector_store=SimpleNamespace(),
        egress_relay=EgressRelay(answer),
    )
    indexer.set_image_captioning(enabled=True, provider="openai")
    monkeypatch.setattr(indexer, "_parse_pdf", lambda _path: ([(1, text)] if text else [], 1))
    extractor = importlib.import_module("worker.image_extractor")
    monkeypatch.setattr(
        extractor, "extract_images",
        lambda *_args, **_kwargs: [SimpleNamespace(path=str(image), page=1, index_in_page=0)],
    )
    worker = importlib.import_module("local_indexer_worker")
    monkeypatch.setattr(worker, "_validate_file_path_within_roots", lambda path: path)
    return indexer, pdf


@pytest.mark.parametrize("text", ["", "Body text beside the image."], ids=["scanned", "with-text"])
@pytest.mark.parametrize("answer", [_answer_499("cancelled"), _channel_closed], ids=["cancelled", "channel-closed"])
def test_a_document_cut_off_by_the_stop_is_failed_and_taken_again(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, answer: Callable[..., Any], text: str,
) -> None:
    indexer, pdf = _indexer(tmp_path, monkeypatch, answer, text)

    result = indexer.index_file(str(pdf))

    assert (result.status, result.failure_kind, result.retryable) == ("failed", "caption", True)
    with sqlite3.connect(tmp_path / "fts5.sqlite") as conn:
        assert conn.execute("SELECT status FROM documents").fetchall() == [("failed",)]


def test_one_image_that_timed_out_is_still_skipped(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    indexer, pdf = _indexer(tmp_path, monkeypatch, _answer_499("timeout"), "")
    assert indexer.index_file(str(pdf)).status == "indexed"
