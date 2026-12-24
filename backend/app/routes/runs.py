import logging
import os
from typing import Optional
from fastapi import (
    APIRouter,
    UploadFile,
    File,
    Form,
    Depends,
    HTTPException,
    Query,
    status,
)
from sqlalchemy.orm import Session
from app.config import settings
from app.database.connection import get_db
from app.database.repositories import RunRepository
from app.services.fasta_parser import parse_fasta_text
from app.services.biodiversity_service import (
    BiodiversityService,
    parse_abundance_table,
    parse_metadata_table,
    read_table_upload,
)
from app.services.ml_client import (
    MLServiceClient,
    build_valid_fasta,
    merge_and_validate_contract_payload,
)
from app.services.run_service import RunService
from app.services.validation import sanitize_filename, validate_fasta_content
from app.schemas.run import (
    RunDetailResponse,
    RunListResponse,
    PaginatedSequencesResponse,
    RunInsightsResponse,
    RunSequenceRecord,
)

logger = logging.getLogger("edna-explorer-api.runs")

router = APIRouter(prefix="/runs", tags=["Analysis Run Management"])


@router.post(
    "",
    response_model=RunDetailResponse,
    status_code=status.HTTP_201_CREATED,
    summary="Upload FASTA sequence file and create a persistent Analysis Run",
    description=(
        "Accepts a FASTA file (.fasta, .fa, .fna) along with optional analysis parameters. "
        "Validates sequence chemistry and structure using the FASTA validator, creates a persistent "
        "Analysis Run entity in SQLite, saves individual sequence metadata, errors, and QC flags, "
        "and returns the saved run details. Note: ML classification is pending integration."
    ),
)
async def create_analysis_run(
    file: UploadFile = File(..., description="FASTA sequence file (.fasta, .fa, .fna)"),
    abundance_file: Optional[UploadFile] = File(None, description="Optional ASV abundance CSV/TSV table"),
    metadata_file: Optional[UploadFile] = File(None, description="Optional sample metadata CSV/TSV table"),
    threshold_tau: Optional[float] = Form(0.60, description="Operating confidence threshold tau (default 0.60)"),
    reference_database: Optional[str] = Form("PR2 v5.0.0", description="Target taxonomic reference database"),
    marker_gene: Optional[str] = Form("18S rRNA", description="Target amplicon gene"),
    marker_region: Optional[str] = Form("V4", description="Specific amplicon hypervariable region"),
    target_group: Optional[str] = Form("eukaryotes", description="Target biological domain / group"),
    db: Session = Depends(get_db),
) -> RunDetailResponse:
    filename = sanitize_filename(file.filename)

    # 1. Extension validation
    _, ext = os.path.splitext(filename)
    if ext.lower() not in settings.ALLOWED_EXTENSIONS:
        allowed_str = ", ".join(settings.ALLOWED_EXTENSIONS)
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Unsupported file extension '{ext}'. Allowed extensions: {allowed_str}.",
        )

    # 2. File size streaming constraint
    content_chunks = []
    total_bytes = 0
    chunk_size = 1024 * 1024  # 1 MB

    while True:
        chunk = await file.read(chunk_size)
        if not chunk:
            break
        total_bytes += len(chunk)
        if total_bytes > settings.MAX_FILE_SIZE_BYTES:
            max_mb = settings.MAX_FILE_SIZE_BYTES // (1024 * 1024)
            status_code = getattr(status, "HTTP_413_CONTENT_TOO_LARGE", 413)
            raise HTTPException(
                status_code=status_code,
                detail=f"File size exceeds maximum allowed limit of {max_mb} MB.",
            )
        content_chunks.append(chunk)

    raw_bytes = b"".join(content_chunks)

    # 3. Decode text safely
    try:
        content_str = raw_bytes.decode("utf-8")
    except UnicodeDecodeError:
        try:
            content_str = raw_bytes.decode("latin-1")
        except Exception:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="File contains binary content that could not be decoded as text.",
            )

    # 3b. Optional Biodiversity Table Ingestion & Cross-File Reconciliation
    abundance_data = None
    metadata_data = None
    reconcile_warnings = []
    has_abundance_table = False
    has_metadata_table = False

    if abundance_file is not None or metadata_file is not None:
        pre_validation = validate_fasta_content(
            filename=filename,
            content_str=content_str,
            file_size_bytes=total_bytes,
        )
        fasta_seq_ids = [s.sequence_id for s in pre_validation.sequences]
        valid_seq_ids = [s.sequence_id for s in pre_validation.sequences if s.valid]

        if abundance_file is not None:
            ab_filename, ab_content = await read_table_upload(
                abundance_file,
                max_bytes=settings.MAX_ABUNDANCE_FILE_SIZE_BYTES,
                label="abundance table",
            )
            try:
                abundance_data, ab_warnings = parse_abundance_table(
                    content_str=ab_content,
                    filename=ab_filename,
                    fasta_seq_ids=fasta_seq_ids,
                    valid_seq_ids=valid_seq_ids,
                )
                has_abundance_table = True
                reconcile_warnings.extend(ab_warnings)
            except ValueError as exc:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail=str(exc),
                )

        if metadata_file is not None:
            md_filename, md_content = await read_table_upload(
                metadata_file,
                max_bytes=settings.MAX_METADATA_FILE_SIZE_BYTES,
                label="metadata table",
            )
            try:
                sample_ids_for_md = abundance_data["sample_ids"] if abundance_data is not None else None
                metadata_data, md_warnings = parse_metadata_table(
                    content_str=md_content,
                    filename=md_filename,
                    abundance_sample_ids=sample_ids_for_md,
                )
                has_metadata_table = metadata_data is not None
                reconcile_warnings.extend(md_warnings)
            except ValueError as exc:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail=str(exc),
                )

    # 4. Process validation and persist Analysis Run
    run_detail = RunService.create_run_from_upload(
        db=db,
        filename=filename,
        content_str=content_str,
        file_size_bytes=total_bytes,
        threshold_tau=threshold_tau,
        marker_gene=marker_gene or "18S rRNA",
        marker_region=marker_region or "V4",
        target_group=target_group or "eukaryotes",
        reference_database=reference_database or "PR2 v5.0.0",
        extra_warnings=reconcile_warnings,
    )

    # 5. Trigger external ML classification when ML_SERVICE_URL is configured and valid sequences exist
    effective_tau = threshold_tau if threshold_tau is not None else 0.60
    validated_payload = None
    ml_service_url = (settings.ML_SERVICE_URL or "").strip()
    if ml_service_url and run_detail.valid_sequences > 0:
        try:
            parse_result = parse_fasta_text(content_str)
            seq_models, _ = RunRepository.get_sequences(
                db=db,
                run_id=run_detail.run_id,
                limit=max(run_detail.total_sequences, 1),
                offset=0,
            )
            seq_records = [
                RunSequenceRecord(
                    sequence_id=s.sequence_id,
                    header=s.header,
                    length=s.length,
                    valid=s.valid,
                    qc_flags=s.qc_flags,
                    order_index=s.order_index,
                )
                for s in seq_models
            ]
            parsed_raw_seqs = [rec.sequence for rec in parse_result.records]
            valid_fasta = build_valid_fasta(seq_records, parsed_raw_seqs)

            if valid_fasta.strip():
                ml_client = MLServiceClient(
                    base_url=ml_service_url,
                    timeout_seconds=settings.ML_SERVICE_TIMEOUT_SECONDS,
                )
                contract_payload = await ml_client.predict_contract(
                    fasta_content=valid_fasta,
                    run_id=run_detail.run_id,
                    tau=effective_tau,
                )
                validated_payload = merge_and_validate_contract_payload(
                    contract_payload=contract_payload,
                    run_id=run_detail.run_id,
                    sequence_records=seq_records,
                    run_errors=run_detail.errors,
                )
                RunRepository.save_classification_result(
                    db=db,
                    run_id=run_detail.run_id,
                    payload=validated_payload,
                    is_synthetic=False,
                )
        except Exception as exc:
            logger.error(
                "External ML classification failed for run %s; falling back to unclassified: %s",
                run_detail.run_id,
                exc,
                exc_info=True,
            )
            try:
                db.rollback()
            except Exception as rb_exc:
                logger.warning(
                    "Session rollback after ML failure failed (likely idle SSL drop): %s",
                    rb_exc,
                )
                db.invalidate()
            validated_payload = None

    # 6. Compute & persist Biodiversity Analysis when classification succeeded or abundance data was provided
    if validated_payload is not None or has_abundance_table:
        try:
            if validated_payload is not None:
                payload_dict = validated_payload.model_dump(mode="json")
                bio_sequences = payload_dict.get("sequences") or []
                bio_ranks = list((payload_dict.get("run") or {}).get("ranks") or [])
            else:
                seq_models, _ = RunRepository.get_sequences(
                    db=db,
                    run_id=run_detail.run_id,
                    limit=max(run_detail.total_sequences, 1),
                    offset=0,
                )
                bio_ranks = [
                    "domain", "supergroup", "division", "subdivision",
                    "class", "order", "family", "genus",
                ]
                bio_sequences = [
                    {
                        "id": s.sequence_id,
                        "status": "unassigned" if s.valid else "invalid_input",
                        "assigned_depth": 0,
                        "lineage": [],
                        "extras": None,
                    }
                    for s in seq_models
                ]

            biodiversity_payload = BiodiversityService.compute_biodiversity_payload(
                run_id=run_detail.run_id,
                sequences=bio_sequences,
                ranks=bio_ranks,
                tau=effective_tau,
                abundance_data=abundance_data,
                metadata_data=metadata_data,
            )
            RunRepository.save_biodiversity_analysis(
                db=db,
                run_id=run_detail.run_id,
                has_abundance_table=has_abundance_table,
                has_metadata_table=has_metadata_table,
                abundance_data=abundance_data,
                metadata_data=metadata_data,
                biodiversity_payload=biodiversity_payload,
            )
        except Exception as exc:
            logger.error(
                "Failed to persist biodiversity analysis for run %s: %s",
                run_detail.run_id,
                exc,
                exc_info=True,
            )
            db.rollback()

    refreshed_detail = RunService.get_run_detail(db=db, run_id=run_detail.run_id)
    return refreshed_detail if refreshed_detail is not None else run_detail


@router.get(
    "",
    response_model=RunListResponse,
    summary="List persistent Analysis Runs",
    description="Returns a paginated list of saved Analysis Runs ordered by creation date (newest first).",
)
def list_analysis_runs(
    limit: int = Query(20, ge=1, le=100, description="Maximum runs to return"),
    offset: int = Query(0, ge=0, description="Offset for pagination"),
    db: Session = Depends(get_db),
) -> RunListResponse:
    return RunService.list_runs(db=db, limit=limit, offset=offset)


@router.get(
    "/{run_id}",
    response_model=RunDetailResponse,
    summary="Get single Analysis Run details",
    description="Returns detailed information for a run including errors, QC warnings, and a sample preview.",
)
def get_analysis_run(
    run_id: str,
    db: Session = Depends(get_db),
) -> RunDetailResponse:
    run = RunService.get_run_detail(db=db, run_id=run_id)
    if not run:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Analysis Run '{run_id}' not found.",
        )
    return run


@router.get(
    "/{run_id}/sequences",
    response_model=PaginatedSequencesResponse,
    summary="Get paginated sequence records for a run",
    description="Returns sequence records associated with a run, preserving original FASTA order.",
)
def get_run_sequences(
    run_id: str,
    limit: int = Query(50, ge=1, le=200, description="Number of sequence records per page"),
    offset: int = Query(0, ge=0, description="Sequence records offset"),
    db: Session = Depends(get_db),
) -> PaginatedSequencesResponse:
    seq_response = RunService.get_run_sequences(db=db, run_id=run_id, limit=limit, offset=offset)
    if not seq_response:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Analysis Run '{run_id}' not found.",
        )
    return seq_response


@router.get(
    "/{run_id}/insights",
    response_model=RunInsightsResponse,
    summary="Get validation-derived statistics for a run",
    description=(
        "Returns summary statistics derived from sequence validation (total, valid, invalid, "
        "QC warnings, min/max/avg length, QC flag distributions). Classification metrics are pending."
    ),
)
def get_run_insights(
    run_id: str,
    db: Session = Depends(get_db),
) -> RunInsightsResponse:
    insights = RunService.get_run_insights(db=db, run_id=run_id)
    if not insights:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Analysis Run '{run_id}' not found.",
        )
    return insights


@router.delete(
    "/{run_id}",
    status_code=status.HTTP_200_OK,
    summary="Delete an Analysis Run and cascade child records",
    description="Permanently deletes an Analysis Run and all associated sequence records, errors, and warnings.",
)
def delete_analysis_run(
    run_id: str,
    db: Session = Depends(get_db),
):
    deleted = RunService.delete_run(db=db, run_id=run_id)
    if not deleted:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Analysis Run '{run_id}' not found.",
        )
    return {"message": f"Analysis Run '{run_id}' and all associated records deleted successfully."}
