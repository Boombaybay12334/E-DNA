"""
Async HTTP client and Contract v1.0 merge helpers for the external eDNA ML microservice.
"""

import logging
from typing import Any, Dict, List, Optional
import httpx

from app.config import settings
from app.schemas.result import ClassificationResultPayload, SequenceResultItem
from app.schemas.run import RunErrorRecord, RunSequenceRecord
from app.services.result_service import ResultProcessingService
from app.services.result_validator import ResultContractValidator

logger = logging.getLogger("edna-explorer-api.ml_client")


class MLServiceClient:
    """Async client for communicating with the external eDNA ML classification service."""

    def __init__(
        self,
        base_url: Optional[str] = None,
        timeout_seconds: Optional[float] = None,
    ) -> None:
        raw_url = base_url if base_url is not None else settings.ML_SERVICE_URL
        self.base_url = raw_url.strip().rstrip("/") if raw_url else ""
        self.timeout_seconds = (
            timeout_seconds if timeout_seconds is not None else settings.ML_SERVICE_TIMEOUT_SECONDS
        )

    async def predict_contract(
        self,
        fasta_content: str,
        run_id: str,
        tau: float,
    ) -> Dict[str, Any]:
        """
        Submits valid sequences as FASTA to POST {ML_SERVICE_URL}/predict-contract
        and returns the parsed Contract v1.0 JSON response.
        """
        if not self.base_url:
            raise ValueError("ML_SERVICE_URL is not configured.")

        endpoint = f"{self.base_url}/predict-contract"
        headers = {
            "ngrok-skip-browser-warning": "true",
        }
        files = {
            "fasta": (f"{run_id}.fasta", fasta_content.encode("utf-8"), "text/plain"),
        }
        data = {
            "run_id": run_id,
            "tau": str(tau),
        }

        async with httpx.AsyncClient(timeout=self.timeout_seconds) as client:
            response = await client.post(
                endpoint,
                files=files,
                data=data,
                headers=headers,
            )
            response.raise_for_status()
            return response.json()


def build_valid_fasta(
    sequence_records: List[RunSequenceRecord],
    parsed_sequences: List[str],
) -> str:
    """
    Constructs a clean FASTA string containing ONLY records that passed intake validation.
    Preserves original FASTA order among valid sequences.
    """
    lines: List[str] = []
    for rec, raw_seq in zip(sequence_records, parsed_sequences):
        if rec.valid and raw_seq:
            lines.append(f">{rec.sequence_id}\n{raw_seq}\n")
    return "".join(lines)


def merge_and_validate_contract_payload(
    contract_payload: Dict[str, Any],
    run_id: str,
    sequence_records: List[RunSequenceRecord],
    run_errors: List[RunErrorRecord],
) -> ClassificationResultPayload:
    """
    Merges any invalid_input sequences from the upload back into contract_payload['sequences']
    preserving original FASTA order_index, recomputes summary counts, and validates against
    Contract v1.0 via ResultContractValidator.
    """
    payload_copy: Dict[str, Any] = dict(contract_payload)
    run_meta = dict(payload_copy.get("run") or {})
    run_meta["run_id"] = run_id
    payload_copy["run"] = run_meta

    ranks: List[str] = list(run_meta.get("ranks") or [])
    if not ranks:
        raise ValueError("ML service response is missing non-empty 'run.ranks'.")

    ml_by_id: Dict[str, Dict[str, Any]] = {}
    for item in payload_copy.get("sequences") or []:
        if isinstance(item, dict) and item.get("id"):
            ml_by_id[str(item["id"])] = item

    errors_by_id: Dict[str, List[str]] = {}
    for err in run_errors:
        if err.sequence_id:
            errors_by_id.setdefault(err.sequence_id, []).append(err.message)

    merged_sequences: List[Dict[str, Any]] = []
    for rec in sorted(sequence_records, key=lambda r: r.order_index):
        if rec.valid:
            ml_item = ml_by_id.get(rec.sequence_id)
            if ml_item is not None:
                merged_item = dict(ml_item)
                if merged_item.get("length") is None:
                    merged_item["length"] = rec.length
                existing_warnings = list(merged_item.get("warnings") or [])
                for flag in rec.qc_flags or []:
                    if flag not in existing_warnings:
                        existing_warnings.append(flag)
                merged_item["warnings"] = existing_warnings
                merged_sequences.append(merged_item)
            else:
                merged_sequences.append(
                    {
                        "id": rec.sequence_id,
                        "length": rec.length,
                        "status": "unassigned",
                        "assigned_depth": 0,
                        "deepest_rank": None,
                        "deepest_taxon": None,
                        "lineage": [
                            {
                                "rank": rank,
                                "taxon": None,
                                "confidence": None,
                                "assigned": False,
                            }
                            for rank in ranks
                        ],
                        "warnings": ["no_prediction_returned", *(rec.qc_flags or [])],
                    }
                )
        else:
            invalid_warnings = list(rec.qc_flags or [])
            for err_msg in errors_by_id.get(rec.sequence_id, []):
                if err_msg not in invalid_warnings:
                    invalid_warnings.append(err_msg)
            if not invalid_warnings:
                invalid_warnings = ["invalid_input"]

            merged_sequences.append(
                {
                    "id": rec.sequence_id,
                    "length": rec.length,
                    "status": "invalid_input",
                    "assigned_depth": 0,
                    "deepest_rank": None,
                    "deepest_taxon": None,
                    "lineage": [
                        {
                            "rank": rank,
                            "taxon": None,
                            "confidence": None,
                            "assigned": False,
                        }
                        for rank in ranks
                    ],
                    "warnings": invalid_warnings,
                }
            )

    payload_copy["sequences"] = merged_sequences

    # Recompute summary over the full merged sequence list (valid + invalid_input)
    seq_models = [SequenceResultItem.model_validate(seq) for seq in merged_sequences]
    recomputed_summary = ResultProcessingService.compute_summary(seq_models, ranks)
    payload_copy["summary"] = recomputed_summary.model_dump(mode="json")

    report = ResultContractValidator.validate_dict(payload_copy)
    if not report.valid:
        err_msgs = "; ".join(f"{e.path}: {e.message}" for e in report.errors)
        raise ValueError(f"Merged ML payload failed Contract v1.0 validation: {err_msgs}")

    return ClassificationResultPayload.model_validate(payload_copy)
