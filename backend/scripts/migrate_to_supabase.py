#!/usr/bin/env python3
"""
Idempotent CLI script to initialize Supabase (PostgreSQL) tables and migrate any
existing local SQLite data into Supabase.

Usage:
    python backend/scripts/migrate_to_supabase.py
"""

from __future__ import annotations

import os
import sys
from pathlib import Path
from typing import Dict, Optional, Set

from dotenv import dotenv_values
from sqlalchemy import func, inspect, text
from sqlalchemy.engine import Engine
from sqlalchemy.orm import Session, sessionmaker

BACKEND_DIR = Path(__file__).resolve().parent.parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from app.database.connection import Base, build_engine, normalize_database_url  # noqa: E402
from app.database.models import (  # noqa: E402
    AnalysisRunModel,
    BiodiversityAnalysisModel,
    ClassificationResultModel,
    RunErrorModel,
    RunWarningModel,
    SequenceRecordModel,
)


def resolve_target_database_url() -> str:
    """Resolves DATABASE_URL from environment or backend/.env."""
    env_url = os.environ.get("DATABASE_URL", "").strip()
    if env_url:
        return env_url

    env_path = BACKEND_DIR / ".env"
    if env_path.is_file():
        values = dotenv_values(env_path)
        file_url = (values.get("DATABASE_URL") or "").strip()
        if file_url:
            return file_url

    raise RuntimeError(
        "DATABASE_URL is not set in the environment or backend/.env."
    )


def find_local_sqlite_db() -> Optional[Path]:
    """Finds an existing local SQLite database file if present."""
    candidates = [
        BACKEND_DIR / "edna_explorer.db",
        Path.cwd() / "edna_explorer.db",
    ]
    for candidate in candidates:
        if candidate.is_file() and candidate.stat().st_size > 0:
            return candidate.resolve()
    return None


def copy_sqlite_to_target(
    source_engine: Engine,
    target_engine: Engine,
) -> Dict[str, int]:
    """
    Copies runs and dependent child rows from source_engine into target_engine
    in dependency order, skipping any run_id that already exists in target_engine.
    """
    source_inspector = inspect(source_engine)
    if not source_inspector.has_table("analysis_runs"):
        return {
            "analysis_runs": 0,
            "sequence_records": 0,
            "run_errors": 0,
            "run_warnings": 0,
            "classification_results": 0,
            "skipped_runs": 0,
        }

    SourceSession = sessionmaker(autocommit=False, autoflush=False, bind=source_engine)
    TargetSession = sessionmaker(autocommit=False, autoflush=False, bind=target_engine)

    copied_counts: Dict[str, int] = {
        "analysis_runs": 0,
        "sequence_records": 0,
        "run_errors": 0,
        "run_warnings": 0,
        "classification_results": 0,
        "biodiversity_analyses": 0,
        "skipped_runs": 0,
    }

    with SourceSession() as src_db, TargetSession() as dst_db:
        existing_run_ids: Set[str] = {
            row[0] for row in dst_db.query(AnalysisRunModel.run_id).all()
        }

        source_runs = src_db.query(AnalysisRunModel).all()
        new_run_ids: Set[str] = set()

        try:
            # 1. analysis_runs
            for run in source_runs:
                if run.run_id in existing_run_ids:
                    copied_counts["skipped_runs"] += 1
                    continue

                new_run_ids.add(run.run_id)
                dst_db.add(
                    AnalysisRunModel(
                        run_id=run.run_id,
                        filename=run.filename,
                        file_size_bytes=run.file_size_bytes,
                        created_at=run.created_at,
                        updated_at=run.updated_at,
                        total_sequences=run.total_sequences,
                        valid_sequences=run.valid_sequences,
                        invalid_sequences=run.invalid_sequences,
                        qc_warning_count=run.qc_warning_count,
                        validation_status=run.validation_status,
                        run_status=run.run_status,
                        classification_status=run.classification_status,
                        marker_gene=run.marker_gene,
                        marker_region=run.marker_region,
                        target_group=run.target_group,
                        reference_database=run.reference_database,
                        threshold_tau=run.threshold_tau,
                        error_summary=run.error_summary,
                    )
                )
                copied_counts["analysis_runs"] += 1

            dst_db.flush()

            if new_run_ids:
                # 2. sequence_records
                if source_inspector.has_table("sequence_records"):
                    seq_rows = (
                        src_db.query(SequenceRecordModel)
                        .filter(SequenceRecordModel.run_id.in_(new_run_ids))
                        .order_by(SequenceRecordModel.order_index.asc())
                        .all()
                    )
                    for seq in seq_rows:
                        dst_db.add(
                            SequenceRecordModel(
                                run_id=seq.run_id,
                                sequence_id=seq.sequence_id,
                                header=seq.header,
                                length=seq.length,
                                valid=seq.valid,
                                qc_flags=seq.qc_flags,
                                order_index=seq.order_index,
                            )
                        )
                        copied_counts["sequence_records"] += 1

                # 3. run_errors
                if source_inspector.has_table("run_errors"):
                    err_rows = (
                        src_db.query(RunErrorModel)
                        .filter(RunErrorModel.run_id.in_(new_run_ids))
                        .all()
                    )
                    for err in err_rows:
                        dst_db.add(
                            RunErrorModel(
                                run_id=err.run_id,
                                sequence_id=err.sequence_id,
                                message=err.message,
                            )
                        )
                        copied_counts["run_errors"] += 1

                # 4. run_warnings
                if source_inspector.has_table("run_warnings"):
                    warn_rows = (
                        src_db.query(RunWarningModel)
                        .filter(RunWarningModel.run_id.in_(new_run_ids))
                        .all()
                    )
                    for warn in warn_rows:
                        dst_db.add(
                            RunWarningModel(
                                run_id=warn.run_id,
                                sequence_id=warn.sequence_id,
                                qc_flags=warn.qc_flags,
                                message=warn.message,
                            )
                        )
                        copied_counts["run_warnings"] += 1

                # 5. classification_results
                if source_inspector.has_table("classification_results"):
                    res_rows = (
                        src_db.query(ClassificationResultModel)
                        .filter(ClassificationResultModel.run_id.in_(new_run_ids))
                        .all()
                    )
                    for res in res_rows:
                        dst_db.add(
                            ClassificationResultModel(
                                run_id=res.run_id,
                                contract_version=res.contract_version,
                                model_name=res.model_name,
                                model_version=res.model_version,
                                code_commit=res.code_commit,
                                reference_name=res.reference_name,
                                reference_version=res.reference_version,
                                reference_subset=res.reference_subset,
                                marker_gene=res.marker_gene,
                                marker_region=res.marker_region,
                                threshold_tau=res.threshold_tau,
                                threshold_rule=res.threshold_rule,
                                confidence_semantics=res.confidence_semantics,
                                ranks=res.ranks,
                                result_payload=res.result_payload,
                                summary=res.summary,
                                is_synthetic=res.is_synthetic,
                                created_at=res.created_at,
                            )
                        )
                        copied_counts["classification_results"] += 1

                # 6. biodiversity_analyses
                if source_inspector.has_table("biodiversity_analyses"):
                    bio_rows = (
                        src_db.query(BiodiversityAnalysisModel)
                        .filter(BiodiversityAnalysisModel.run_id.in_(new_run_ids))
                        .all()
                    )
                    for bio in bio_rows:
                        dst_db.add(
                            BiodiversityAnalysisModel(
                                run_id=bio.run_id,
                                has_abundance_table=bio.has_abundance_table,
                                has_metadata_table=bio.has_metadata_table,
                                abundance_data=bio.abundance_data,
                                metadata_data=bio.metadata_data,
                                biodiversity_payload=bio.biodiversity_payload,
                                updated_at=bio.updated_at,
                            )
                        )
                        copied_counts["biodiversity_analyses"] += 1

            dst_db.commit()
        except Exception:
            dst_db.rollback()
            raise

    return copied_counts


def get_target_row_counts(target_engine: Engine) -> Dict[str, int]:
    """Queries current row counts across all 5 application tables in the target DB."""
    TargetSession = sessionmaker(autocommit=False, autoflush=False, bind=target_engine)
    tables = [
        ("analysis_runs", AnalysisRunModel),
        ("sequence_records", SequenceRecordModel),
        ("run_errors", RunErrorModel),
        ("run_warnings", RunWarningModel),
        ("classification_results", ClassificationResultModel),
        ("biodiversity_analyses", BiodiversityAnalysisModel),
    ]
    counts: Dict[str, int] = {}
    with TargetSession() as db:
        for name, model in tables:
            counts[name] = db.query(func.count()).select_from(model).scalar() or 0
    return counts


def migrate_to_supabase(
    target_url: Optional[str] = None,
    sqlite_path: Optional[Path] = None,
) -> Dict[str, int]:
    """Executes the full connectivity check, schema creation, and SQLite->Supabase copy."""
    raw_url = target_url or resolve_target_database_url()
    normalized_url = normalize_database_url(raw_url)

    if normalized_url.startswith("sqlite"):
        raise RuntimeError(
            "Target DATABASE_URL points to SQLite. Update backend/.env with your Supabase PostgreSQL URL first."
        )

    if "<PROJECT_REF>" in normalized_url or "<YOUR_DB_PASSWORD>" in normalized_url or "<REGION>" in normalized_url:
        raise RuntimeError(
            "Target DATABASE_URL still contains placeholder values (<PROJECT_REF>, <YOUR_DB_PASSWORD>, or <REGION>). "
            "Please replace them in backend/.env before running this migration."
        )

    target_engine = build_engine(normalized_url)
    try:
        # 1. Verify connectivity
        print("[1/4] Verifying connectivity to Supabase PostgreSQL...")
        with target_engine.connect() as conn:
            conn.execute(text("SELECT 1"))
        print("      Connection verified (SELECT 1 succeeded).")

        # 2. Create all SQLAlchemy tables
        print("[2/4] Creating SQLAlchemy schema tables in Supabase (if missing)...")
        Base.metadata.create_all(bind=target_engine)
        print("      Tables ensured successfully.")

        # 3. Copy local SQLite data if present
        local_db = sqlite_path if sqlite_path is not None else find_local_sqlite_db()
        if local_db and local_db.is_file():
            print(f"[3/4] Migrating rows from local SQLite database: {local_db}")
            source_engine = build_engine(f"sqlite:///{local_db}")
            try:
                copied = copy_sqlite_to_target(source_engine, target_engine)
            finally:
                source_engine.dispose()
            print(
                "      Migration complete: "
                f"runs={copied['analysis_runs']} (skipped={copied['skipped_runs']}), "
                f"sequences={copied['sequence_records']}, "
                f"errors={copied['run_errors']}, "
                f"warnings={copied['run_warnings']}, "
                f"results={copied['classification_results']}, "
                f"biodiversity={copied['biodiversity_analyses']}"
            )
        else:
            print("[3/4] No populated local SQLite database found; skipping row copy.")

        # 4. Print verification summary
        print("[4/4] Verifying row counts in Supabase:")
        counts = get_target_row_counts(target_engine)
        for table_name, count in counts.items():
            print(f"      - {table_name}: {count}")
        return counts
    finally:
        target_engine.dispose()


def main() -> int:
    try:
        migrate_to_supabase()
        return 0
    except Exception as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
