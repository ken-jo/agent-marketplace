"""End to end: the real worker process, spoken to over its stdin and stdout.

The test plays the host and the plugin at once. It sends the hello, indexes a
document while answering the worker's own ``egress_embedding`` requests,
searches, cancels a write mid-egress, and closes stdin. Every line the worker
writes to stdout must be a JSON-RPC frame; its logs must be on stderr.
"""

from __future__ import annotations

import base64
import json
import os
import queue
import sqlite3
import subprocess
import sys
import threading
from pathlib import Path
from typing import Any, Dict, List, Optional

import pytest

_SOURCE = Path(__file__).resolve().parent.parent
_WORKER = _SOURCE / "worker" / "local_indexer_worker.py"

import kiwipiepy  # noqa: E402,F401  -- in the shipped lock; the worker tokenizes with it


class WorkerProcess:
    def __init__(self, tmp_path: Path) -> None:
        self.state_dir = tmp_path / "state"
        self.state_dir.mkdir(exist_ok=True)
        env = {
            key: value
            for key, value in os.environ.items()
            if key in ("PATH", "HOME", "LANG", "LC_ALL", "TMPDIR", "TEMP", "SYSTEMROOT")
        }
        env.update(AVE_WORKER_STATE_DIR=str(self.state_dir), PYTHONDONTWRITEBYTECODE="1")
        self.proc = subprocess.Popen(
            [sys.executable, str(_WORKER), "--workspace", str(tmp_path / "ws"), "--embedding-dimensions", "8"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=env,
        )
        self.frames: "queue.Queue[Optional[Dict[str, Any]]]" = queue.Queue()
        self.non_frames: List[bytes] = []
        self.stderr = bytearray()
        threading.Thread(target=self._read_stdout, daemon=True).start()
        threading.Thread(target=self._read_stderr, daemon=True).start()
        self._next = 1

    def _read_stdout(self) -> None:
        assert self.proc.stdout is not None
        for line in self.proc.stdout:
            try:
                frame = json.loads(line)
                assert isinstance(frame, dict) and frame.get("jsonrpc") == "2.0"
            except Exception:
                self.non_frames.append(line)
                continue
            self.frames.put(frame)
        self.frames.put(None)

    def _read_stderr(self) -> None:
        assert self.proc.stderr is not None
        for line in self.proc.stderr:
            self.stderr.extend(line)

    def send(self, frame: Dict[str, Any]) -> None:
        assert self.proc.stdin is not None
        self.proc.stdin.write((json.dumps({"jsonrpc": "2.0", **frame}) + "\n").encode("utf-8"))
        self.proc.stdin.flush()

    def recv(self, timeout: float = 60.0) -> Dict[str, Any]:
        frame = self.frames.get(timeout=timeout)
        assert frame is not None, f"worker stdout closed; stderr:\n{self.stderr.decode(errors='replace')[-2000:]}"
        return frame

    def request(self, method: str, params: Any = None) -> int:
        request_id = self._next
        self._next += 1
        frame: Dict[str, Any] = {"id": request_id, "method": method}
        if params is not None:
            frame["params"] = params
        self.send(frame)
        return request_id

    def answer_until(self, request_id: int, egress: List[Dict[str, Any]]) -> Dict[str, Any]:
        """Play the plugin: answer worker egress requests until ``request_id`` is answered."""
        while True:
            frame = self.recv()
            if frame.get("method") == "egress_embedding":
                egress.append(frame)
                self.send({"id": frame["id"], "result": embedding_answer(frame["params"])})
                continue
            assert frame.get("id") == request_id, frame
            return frame

    def call(self, method: str, params: Any = None) -> Any:
        frame = self.answer_until(self.request(method, params), [])
        assert "result" in frame, frame
        return frame["result"]

    def hello(self) -> Dict[str, Any]:
        self.send({"id": 0, "method": "$/ai.agent-connector.ave/hello",
                   "params": {"protocol": "ave-worker-stdio-control", "versions": ["1"], "frameBytesMax": 16777216}})
        return self.recv()

    def interruptible_upload(self) -> Path:
        snapshot = {"snapshot_id": "partial"}
        self.call("legacy_snapshot_begin", snapshot)
        self.call("legacy_snapshot_chunk", {
            **snapshot, "part": "database", "offset": 0, "data": "YWJj",
        })
        [stage] = self.state_dir.glob("legacy-manifest-*")
        assert (stage / "fts5.sqlite").read_bytes() == b"abc"
        return stage


def embedding_answer(params: Dict[str, Any]) -> Dict[str, Any]:
    body = json.loads(params["body"])
    inputs = body["input"] if isinstance(body["input"], list) else [body["input"]]
    dims = int(body.get("dimensions") or 8)
    data = [
        {"object": "embedding", "index": i, "embedding": [((i + j) % 7) / 7.0 + 0.01 for j in range(dims)]}
        for i in range(len(inputs))
    ]
    return {
        "status": 200,
        "headers": {"content-type": "application/json"},
        "body": json.dumps({"object": "list", "data": data, "model": body["model"],
                            "usage": {"prompt_tokens": 1, "total_tokens": 1}}),
    }


@pytest.fixture
def start_worker(tmp_path: Path) -> Any:
    processes = []

    def start() -> WorkerProcess:
        process = WorkerProcess(tmp_path)
        processes.append(process)
        return process

    yield start
    for process in processes:
        if process.proc.poll() is None:
            process.proc.kill()
            process.proc.wait(10)


def test_the_real_worker_speaks_stdio_control_v1(start_worker: Any, tmp_path: Path) -> None:
    docs = tmp_path / "docs"
    docs.mkdir()
    first = docs / "budget.md"
    first.write_text("# 분기 예산\n\n분기 예산 보고서는 매출과 비용을 다룬다.\n", encoding="utf-8")
    second = docs / "travel.md"
    second.write_text("# 출장 규정\n\n출장비는 영수증으로 정산한다.\n", encoding="utf-8")

    # The hello is answered first, before anything else is written.
    worker = start_worker()
    assert worker.hello() == {"jsonrpc": "2.0", "id": 0,
                             "result": {"protocol": "ave-worker-stdio-control", "version": "1"}}

    assert worker.call("worker_health")["status"] == "ok"
    info = worker.call("runtime_info")
    assert info["index_root"] == str(worker.state_dir / "index")
    assert info["document_count"] == 0

    old = tmp_path / "plugin-data" / "fts5.sqlite"
    old.parent.mkdir()
    snapshot = {"snapshot_id": "stdio-test"}
    writer = sqlite3.connect(old)
    try:
        writer.execute("PRAGMA journal_mode=WAL")
        writer.execute("PRAGMA wal_autocheckpoint=0")
        writer.execute("CREATE TABLE documents(doc_id TEXT PRIMARY KEY, path TEXT, mtime_ms INT, status TEXT)")
        writer.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        writer.execute("INSERT INTO documents VALUES('legacy-doc', ?, 1, 'indexed')", (str(first),))
        writer.commit()
        wal = old.with_name("fts5.sqlite-wal")
        original = (old.read_bytes(), wal.read_bytes())
        abandoned = worker.interruptible_upload()
        worker.proc.kill()
        worker.proc.wait(10)
        assert abandoned.is_dir()

        unrelated = worker.state_dir / "other-state"
        unrelated.mkdir()
        (unrelated / "legacy-manifest-nested").mkdir()
        worker = start_worker()
        worker.hello()
        assert worker.call("worker_health")["status"] == "ok"
        assert not abandoned.exists()
        assert (unrelated / "legacy-manifest-nested").is_dir()
        assert (old.read_bytes(), wal.read_bytes()) == original

        worker.call("legacy_snapshot_begin", snapshot)
        for part, path in (("database", old), ("wal", wal)):
            worker.call("legacy_snapshot_chunk", {
                **snapshot, "part": part, "offset": 0, "data": base64.b64encode(path.read_bytes()).decode(),
            })
    finally:
        writer.close()
    legacy = worker.call("legacy_index_manifest", snapshot)
    assert [doc["doc_id"] for doc in legacy["documents"]] == ["legacy-doc"]
    assert legacy["next_after"] is None
    worker.call("legacy_snapshot_discard", snapshot)
    assert not list(worker.state_dir.glob("legacy-manifest-*"))

    worker.call("runtime_allowed_roots", {"roots": [str(docs)]})
    assert worker.call("indexer_set_embedding_egress", {"enabled": True}) == {"embeddingEgress": True}

    # Indexing embeds through the plugin: the worker asks, the test answers.
    egress: List[Dict[str, Any]] = []
    answer = worker.answer_until(worker.request("indexer_reindex", {"file_path": str(first)}), egress)
    result = answer["result"]
    assert result["status"] == "indexed", result
    assert result["embedded"] is True
    assert egress, "the worker embedded without asking the plugin"
    for frame in egress:
        assert frame["id"].startswith("w-")
        assert frame["params"]["path"] == "/embeddings"
        assert "authorization" not in {k.lower() for k in frame["params"]["headers"]}

    docs_listed = worker.call("documents_list")
    assert docs_listed["next_after"] is None
    assert [Path(d["path"]).name for d in docs_listed["documents"]] == ["budget.md"]
    assert [doc["path"] for doc in docs_listed["documents"]] == [doc["path"] for doc in legacy["documents"]]
    hits = worker.call("search_bm25", {"query": "예산", "topK": 5})
    assert hits and hits[0]["doc_name"] == "budget.md"

    # Cancel a write while its embedding request is outstanding: the worker
    # still answers the cancelled request, after its thread has finished.
    reindex_id = worker.request("indexer_reindex", {"file_path": str(second)})
    egress_request = worker.recv()
    assert egress_request["method"] == "egress_embedding"
    worker.send({"method": "$/ai.agent-connector.ave/cancel", "params": {"id": reindex_id}})
    worker.send({"id": egress_request["id"], "result": embedding_answer(egress_request["params"])})
    cancelled = worker.answer_until(reindex_id, [])
    assert cancelled["error"]["code"] == -32800

    # Requests that fail are JSON-RPC errors, not crashes.
    bad = worker.answer_until(worker.request("search_hybrid", {"topK": 3}), [])
    assert bad["error"]["code"] == -32602

    # stdin EOF ends the worker.
    stage = worker.interruptible_upload()
    assert worker.proc.stdin is not None
    worker.proc.stdin.close()
    assert worker.proc.wait(30) == 0
    assert not stage.exists()
    assert worker.frames.get(timeout=5) is None  # nothing after the last answer

    assert worker.non_frames == [], worker.non_frames
    log = worker.stderr.decode("utf-8", errors="replace")
    assert '"event": "worker.ready"' in log
    assert '"reason": "stdin-eof"' in log


def test_a_restarted_worker_removes_an_old_document_without_further_input(start_worker: Any, tmp_path: Path) -> None:
    old = tmp_path / "old.md"
    old.write_text("# Orchard\n\nThe harvest report covers apples and pears.\n", encoding="utf-8")
    first = start_worker()
    first.hello()
    first.call("runtime_allowed_roots", {"roots": [str(tmp_path)]})
    assert first.call("indexer_reindex", {"file_path": str(old)})["status"] == "indexed"
    first.proc.stdin.close()
    assert first.proc.wait(30) == 0

    # The removal loads the vector store while the reader waits for a line that
    # does not come: the extension's start sends nothing before this answer.
    worker = start_worker()
    worker.hello()
    [document] = worker.call("documents_list")["documents"]
    assert worker.call("documents_delete", {"doc_id": document["doc_id"]})["removed"] is True
    assert worker.call("indexer_reconcile")["checked"] is True
    assert worker.call("search_bm25", {"query": "harvest", "topK": 5}) == []


def test_shutdown_notification_ends_the_worker(start_worker: Any) -> None:
    worker = start_worker()
    worker.hello()
    stage = worker.interruptible_upload()
    assert worker.call("worker_shutdown") == {"bye": True}
    assert not stage.exists()
    worker.send({"method": "$/ai.agent-connector.ave/shutdown"})
    assert worker.proc.wait(30) == 0
    assert worker.non_frames == []
