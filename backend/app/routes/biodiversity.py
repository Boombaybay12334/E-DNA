"""
REST API endpoint for run-level Biodiversity Analysis (Alpha, Relative Abundance, Beta & PCoA).
"""

from typing import Any, Dict
from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy.orm import Session

from app.database.connection import get_db
from app.database.repositories import RunRepository
from app.services.biodiversity_service import BiodiversityService

router = APIRouter(tags=["Biodiversity Analysis"])


@router.get(
    "/runs/{run_id}/biodiversity",
    summary="Get biodiversity metrics (Alpha, Relative Abundance, Beta & PCoA) for an Analysis Run",
    description=(
        "Returns persisted biodiversity analysis metrics synchronized with the run's active "
        "classification threshold tau. For classified runs without an explicit abundance table, "
        "computes unweighted ASV-level metrics on the fly."
    ),
)
def get_run_biodiversity(
    run_id: str,
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    run = RunRepository.get_by_id(db, run_id)
    if not run:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Analysis Run '{run_id}' not found.",
        )

    bio_model = RunRepository.get_biodiversity_analysis(db, run_id)
    if (
        bio_model
        and bio_model.biodiversity_payload is not None
        and "rarefaction_curves" in bio_model.biodiversity_payload
        and "novel_clusters" in bio_model.biodiversity_payload
        and "asv_read_totals" in bio_model.biodiversity_payload
    ):
        return bio_model.biodiversity_payload

    result_model = RunRepository.get_classification_result(db, run_id)
    if result_model and result_model.result_payload:
        result_payload = result_model.result_payload
        tau = float((result_payload.get("run") or {}).get("threshold", {}).get("tau", run.threshold_tau or 0.60))
        ranks = list((result_payload.get("run") or {}).get("ranks") or [])
        sequences = list(result_payload.get("sequences") or [])

        abundance_data = bio_model.abundance_data if bio_model else None
        metadata_data = bio_model.metadata_data if bio_model else None
        has_abundance = bio_model.has_abundance_table if bio_model else False
        has_metadata = bio_model.has_metadata_table if bio_model else False

        computed = BiodiversityService.compute_biodiversity_payload(
            run_id=run_id,
            sequences=sequences,
            ranks=ranks,
            tau=tau,
            abundance_data=abundance_data,
            metadata_data=metadata_data,
        )
        RunRepository.save_biodiversity_analysis(
            db=db,
            run_id=run_id,
            has_abundance_table=has_abundance,
            has_metadata_table=has_metadata,
            abundance_data=abundance_data,
            metadata_data=metadata_data,
            biodiversity_payload=computed,
        )
        return computed

    if bio_model and bio_model.biodiversity_payload is not None:
        return bio_model.biodiversity_payload

    raise HTTPException(
        status_code=status.HTTP_404_NOT_FOUND,
        detail=f"No biodiversity analysis or completed classification result available for run '{run_id}'.",
    )
