"""
Tests for external ML microservice integration (mocking httpx.AsyncClient.post),
invalid_input sequence merging, graceful degradation on ML errors/timeouts,
PostgreSQL URL normalization & DDL compatibility, and idempotent DB migration.
"""

import io
from unittest.mock import AsyncMock, patch
import httpx
import pytest
from sqlalchemy import create_engine
from sqlalchemy.dialects import postgresql
from sqlalchemy.schema import CreateTable

from app.config import settings
from app.database.connection import Base, build_engine, normalize_database_url
from app.database.models import (
    AnalysisRunModel,
    ClassificationResultModel,
    RunErrorModel,
    RunWarningModel,
    SequenceRecordModel,
)
from app.database.repositories import RunRepository
from scripts.migrate_to_supabase import copy_sqlite_to_target, get_target_row_counts


PR2_RANKS = [
    "domain",
    "supergroup",
    "division",
    "subdivision",
    "class",
    "order",
    "family",
    "genus",
]


def _make_ml_sequence(seq_id: str, length: int, novelty: dict | None = None) -> dict:
    lineage = [
        {"rank": "domain", "taxon": "Eukaryota", "confidence": 0.99, "assigned": True},
        {"rank": "supergroup", "taxon": "TSAR", "confidence": 0.97, "assigned": True},
        {"rank": "division", "taxon": "Alveolata", "confidence": 0.95, "assigned": True},
        {"rank": "subdivision", "taxon": "Dinoflagellata", "confidence": 0.92, "assigned": True},
        {"rank": "class", "taxon": "Dinophyceae", "confidence": 0.88, "assigned": True},
        {"rank": "order", "taxon": "Peridiniales", "confidence": 0.84, "assigned": True},
        {"rank": "family", "taxon": "Protoperidiniaceae", "confidence": 0.79, "assigned": True},
        {"rank": "genus", "taxon": "Protoperidinium", "confidence": 0.72, "assigned": True},
    ]
    item = {
        "id": seq_id,
        "length": length,
        "status": "assigned_full",
        "assigned_depth": 8,
        "deepest_rank": "genus",
        "deepest_taxon": "Protoperidinium",
        "lineage": lineage,
        "warnings": [],
    }
    if novelty is not None:
        item["extras"] = {"novelty": novelty}
    return item


def test_post_runs_ml_classification_merges_invalid_input_in_order(client, monkeypatch):
    """
    Verify POST /api/runs calls ML /predict-contract with only valid sequences,
    merges invalid_input records back at their original order_index, recomputes summary,
    preserves extras.novelty, validates via Contract v1.0, and marks run completed.
    """
    monkeypatch.setattr(settings, "ML_SERVICE_URL", "https://example-ml.ngrok-free.dev")
    monkeypatch.setattr(settings, "ML_SERVICE_TIMEOUT_SECONDS", 300.0)

    fasta_content = (
        ">SEQ_VALID_1\n" + ("ACGT" * 60) + "\n"
        ">SEQ_INVALID_2\nACGT123ZZZ\n"
        ">SEQ_VALID_3\n" + ("TGCA" * 65) + "\n"
    ).encode("utf-8")

    captured_call = {}

    async def fake_post(self, url, *, files=None, data=None, headers=None, **kwargs):
        captured_call["url"] = url
        captured_call["headers"] = headers
        captured_call["data"] = data
        captured_call["fasta_bytes"] = files["fasta"][1]
        captured_call["timeout"] = self.timeout

        run_id = data["run_id"]
        payload = {
            "contract_version": "1.0",
            "run": {
                "run_id": run_id,
                "created_utc": "2026-12-06T10:00:00Z",
                "model": {
                    "name": "RiNALMo-HierAttn",
                    "version": "1.0.0",
                    "code_commit": "abc1234",
                },
                "reference": {
                    "name": "PR2",
                    "version": "5.0.0",
                    "subset": "18S V4",
                },
                "marker": {"gene": "18S rRNA", "region": "V4"},
                "ranks": PR2_RANKS,
                "threshold": {
                    "tau": float(data["tau"]),
                    "rule": "assigned_depth = number of leading ranks >= tau",
                },
                "confidence_semantics": "calibrated softmax probability",
            },
            "sequences": [
                _make_ml_sequence(
                    "SEQ_VALID_1",
                    240,
                    novelty={
                        "knn_1nn_similarity": 0.9412,
                        "score": 0.0588,
                        "putative_novel_genus": None,
                    },
                ),
                _make_ml_sequence(
                    "SEQ_VALID_3",
                    260,
                    novelty={
                        "knn_1nn_similarity": 0.6125,
                        "score": 0.875,
                        "putative_novel_genus": "putative_novel_Dinophyceae_gen_1",
                    },
                ),
            ],
            "summary": {
                "n_sequences": 2,
                "n_by_status": {"assigned_full": 2},
                "n_by_deepest_rank": {"genus": 2},
            },
        }
        return httpx.Response(200, json=payload, request=httpx.Request("POST", url))

    with patch("httpx.AsyncClient.post", new=fake_post):
        response = client.post(
            "/api/runs",
            files={"file": ("mixed_run.fasta", io.BytesIO(fasta_content), "text/plain")},
            data={"threshold_tau": "0.65"},
        )

    assert response.status_code == 201
    run_data = response.json()
    run_id = run_data["run_id"]
    assert run_data["classification_status"] == "completed"
    assert run_data["run_status"] == "completed"
    assert run_data["total_sequences"] == 3
    assert run_data["valid_sequences"] == 2
    assert run_data["invalid_sequences"] == 1

    # Verify ML request details
    assert captured_call["url"] == "https://example-ml.ngrok-free.dev/predict-contract"
    assert captured_call["headers"]["ngrok-skip-browser-warning"] == "true"
    assert captured_call["data"]["run_id"] == run_id
    assert captured_call["data"]["tau"] == "0.65"
    sent_fasta = captured_call["fasta_bytes"].decode("utf-8")
    assert ">SEQ_VALID_1" in sent_fasta
    assert ">SEQ_VALID_3" in sent_fasta
    assert "SEQ_INVALID_2" not in sent_fasta

    # Verify stored results preserve original order_index and recomputed summary
    results_resp = client.get(f"/api/runs/{run_id}/results")
    assert results_resp.status_code == 200
    result_payload = results_resp.json()

    seqs = result_payload["sequences"]
    assert [s["id"] for s in seqs] == ["SEQ_VALID_1", "SEQ_INVALID_2", "SEQ_VALID_3"]
    assert seqs[0]["status"] == "assigned_full"
    assert seqs[1]["status"] == "invalid_input"
    assert seqs[1]["assigned_depth"] == 0
    assert seqs[1]["deepest_rank"] is None
    assert seqs[1]["deepest_taxon"] is None
    assert len(seqs[1]["lineage"]) == 8
    assert seqs[2]["status"] == "assigned_full"
    assert seqs[2]["extras"]["novelty"]["knn_1nn_similarity"] == 0.6125
    assert seqs[2]["extras"]["novelty"]["putative_novel_genus"] == "putative_novel_Dinophyceae_gen_1"

    summary = result_payload["summary"]
    assert summary["n_sequences"] == 3
    assert summary["n_by_status"]["assigned_full"] == 2
    assert summary["n_by_status"]["invalid_input"] == 1
    assert summary["n_by_deepest_rank"]["genus"] == 2
    assert summary["n_by_deepest_rank"]["none"] == 1


@pytest.mark.parametrize(
    "side_effect",
    [
        httpx.ReadTimeout("ML service timed out"),
        httpx.ConnectError("Connection refused"),
        httpx.Response(502, json={"detail": "Bad Gateway"}),
    ],
)
def test_post_runs_graceful_fallback_on_ml_error_or_timeout(client, monkeypatch, side_effect):
    """
    Verify POST /api/runs degrades gracefully when the ML service times out or errors:
    logs error, saves run cleanly, and returns classification_status='unclassified'.
    """
    monkeypatch.setattr(settings, "ML_SERVICE_URL", "https://example-ml.ngrok-free.dev")

    fasta_content = (">SEQ_OK\n" + ("ACGT" * 60) + "\n").encode("utf-8")

    async def failing_post(self, url, **kwargs):
        if isinstance(side_effect, httpx.Response):
            request = httpx.Request("POST", url)
            raise httpx.HTTPStatusError("Upstream error", request=request, response=side_effect)
        raise side_effect

    with patch("httpx.AsyncClient.post", new=failing_post):
        response = client.post(
            "/api/runs",
            files={"file": ("fallback.fasta", io.BytesIO(fasta_content), "text/plain")},
        )

    assert response.status_code == 201
    data = response.json()
    assert data["classification_status"] == "unclassified"
    assert data["run_status"] == "validated"
    assert data["valid_sequences"] == 1

    # Confirm no classification result was attached
    res_get = client.get(f"/api/runs/{data['run_id']}/results")
    assert res_get.status_code == 404


def test_normalize_database_url_and_postgresql_engine_options():
    """Verify URL normalization and pooled PostgreSQL engine construction."""
    assert (
        normalize_database_url("postgres://user:pass@host:6543/postgres?sslmode=require")
        == "postgresql+psycopg://user:pass@host:6543/postgres?sslmode=require"
    )
    assert (
        normalize_database_url("postgresql://user:pass@host:6543/postgres")
        == "postgresql+psycopg://user:pass@host:6543/postgres"
    )
    assert (
        normalize_database_url("postgresql+psycopg://user:pass@host:6543/postgres")
        == "postgresql+psycopg://user:pass@host:6543/postgres"
    )
    assert normalize_database_url("sqlite:///./edna_explorer.db") == "sqlite:///./edna_explorer.db"

    pg_engine = build_engine("postgres://user:pass@localhost:6543/postgres?sslmode=require")
    try:
        assert pg_engine.dialect.name == "postgresql"
        assert pg_engine.dialect.driver == "psycopg"
        assert pg_engine.pool._pre_ping is True
        assert pg_engine.pool._recycle == 300
        assert pg_engine.pool.size() == 5
        assert pg_engine.pool._max_overflow == 10
    finally:
        pg_engine.dispose()


def test_models_compile_cleanly_for_postgresql_dialect():
    """Verify all 5 SQLAlchemy tables compile cleanly for PostgreSQL (JSONB + ON DELETE CASCADE)."""
    pg_dialect = postgresql.dialect()
    expected_tables = {
        "analysis_runs",
        "sequence_records",
        "run_errors",
        "run_warnings",
        "classification_results",
        "biodiversity_analyses",
    }
    assert expected_tables.issubset(set(Base.metadata.tables.keys()))

    for table_name in expected_tables:
        table = Base.metadata.tables[table_name]
        ddl = str(CreateTable(table).compile(dialect=pg_dialect))
        assert table_name in ddl
        if table_name != "analysis_runs":
            assert "ON DELETE CASCADE" in ddl
        if table_name in ("sequence_records", "run_warnings", "classification_results", "biodiversity_analyses"):
            assert "JSONB" in ddl


def test_copy_sqlite_to_target_is_idempotent(tmp_path):
    """Verify migrate_to_supabase copy helper copies all tables in order and skips existing run_ids."""
    src_path = tmp_path / "src.db"
    dst_path = tmp_path / "dst.db"

    src_engine = create_engine(f"sqlite:///{src_path}")
    dst_engine = create_engine(f"sqlite:///{dst_path}")
    try:
        Base.metadata.create_all(bind=src_engine)
        Base.metadata.create_all(bind=dst_engine)

        from sqlalchemy.orm import sessionmaker

        SrcSession = sessionmaker(bind=src_engine)
        with SrcSession() as sdb:
            RunRepository.create_run(
                db=sdb,
                run_data={
                    "run_id": "run-mig-001",
                    "filename": "mig.fasta",
                    "file_size_bytes": 512,
                    "total_sequences": 2,
                    "valid_sequences": 1,
                    "invalid_sequences": 1,
                    "qc_warning_count": 1,
                    "validation_status": "invalid",
                    "run_status": "failed",
                    "classification_status": "unclassified",
                },
                sequences=[
                    {
                        "sequence_id": "S1",
                        "header": "S1",
                        "length": 240,
                        "valid": True,
                        "qc_flags": [],
                        "order_index": 0,
                    },
                    {
                        "sequence_id": "S2",
                        "header": "S2",
                        "length": 10,
                        "valid": False,
                        "qc_flags": ["length_below_200"],
                        "order_index": 1,
                    },
                ],
                errors=[{"sequence_id": "S2", "message": "Invalid base"}],
                warnings=[
                    {
                        "sequence_id": "S2",
                        "qc_flags": ["length_below_200"],
                        "message": "Too short",
                    }
                ],
            )

        first_copy = copy_sqlite_to_target(src_engine, dst_engine)
        assert first_copy["analysis_runs"] == 1
        assert first_copy["sequence_records"] == 2
        assert first_copy["run_errors"] == 1
        assert first_copy["run_warnings"] == 1
        assert first_copy["skipped_runs"] == 0

        # Second run must skip existing run_id cleanly
        second_copy = copy_sqlite_to_target(src_engine, dst_engine)
        assert second_copy["analysis_runs"] == 0
        assert second_copy["skipped_runs"] == 1

        counts = get_target_row_counts(dst_engine)
        assert counts["analysis_runs"] == 1
        assert counts["sequence_records"] == 2
        assert counts["run_errors"] == 1
        assert counts["run_warnings"] == 1
        assert counts["classification_results"] == 0
    finally:
        src_engine.dispose()
        dst_engine.dispose()
