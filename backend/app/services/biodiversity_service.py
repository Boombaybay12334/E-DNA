"""
Biodiversity ingestion, cross-file reconciliation, and ecological diversity math service.

Supports:
- Abundance CSV/TSV parsing with delimiter detection and non-negative validation
- Sample metadata CSV/TSV parsing with type inference and null handling
- Cross-file ASV & sample reconciliation producing structured warnings
- Alpha diversity (Shannon H', Simpson 1-D, Pielou J', richness, novel/unassigned fractions)
- Per-rank taxonomic relative abundance (top 10 + Other + Putative Novel Genus + Unassigned)
- Beta diversity (Bray-Curtis, Jaccard) and 2D Classical MDS / PCoA ordination
- Unweighted fallback mode for FASTA-only runs
"""

from __future__ import annotations

import csv
import io
import math
import os
import re
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
from fastapi import HTTPException, UploadFile, status

from app.services.validation import sanitize_filename

TARGET_PR2_RANKS = ["supergroup", "division", "class", "order", "family", "genus"]
ALLOWED_TABLE_EXTENSIONS = {".csv", ".tsv"}
NULL_STRINGS = {"", "na", "n/a", "null", "none", "nan"}
_INT_PATTERN = re.compile(r"^-?(?:0|[1-9]\d*)$")
_FLOAT_PATTERN = re.compile(r"^-?\d+\.\d+$")


def sanitize_json_numbers(obj: Any) -> Any:
    """Recursively converts NaN/Inf floats to None and -0.0 to 0.0 for strict JSON compliance."""
    if isinstance(obj, float):
        if not math.isfinite(obj):
            return None
        return 0.0 if obj == 0.0 else obj
    if isinstance(obj, np.floating):
        val = float(obj)
        if not math.isfinite(val):
            return None
        return 0.0 if val == 0.0 else val
    if isinstance(obj, np.integer):
        return int(obj)
    if isinstance(obj, dict):
        return {k: sanitize_json_numbers(v) for k, v in obj.items()}
    if isinstance(obj, list):
        return [sanitize_json_numbers(v) for v in obj]
    return obj


async def read_table_upload(
    upload_file: UploadFile,
    max_bytes: int,
    label: str,
) -> Tuple[str, str]:
    """
    Validates extension, enforces streaming size cap, and decodes an uploaded CSV/TSV file.
    """
    filename = sanitize_filename(upload_file.filename)
    _, ext = os.path.splitext(filename)
    if ext.lower() not in ALLOWED_TABLE_EXTENSIONS:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Unsupported {label} extension '{ext}'. Allowed extensions: .csv, .tsv.",
        )

    chunks: List[bytes] = []
    total_bytes = 0
    chunk_size = 1024 * 1024  # 1 MB
    while True:
        chunk = await upload_file.read(chunk_size)
        if not chunk:
            break
        total_bytes += len(chunk)
        if total_bytes > max_bytes:
            max_mb = max_bytes // (1024 * 1024)
            too_large_code = getattr(status, "HTTP_413_CONTENT_TOO_LARGE", 413)
            raise HTTPException(
                status_code=too_large_code,
                detail=f"{label} size exceeds maximum allowed limit of {max_mb} MB.",
            )
        chunks.append(chunk)

    raw_bytes = b"".join(chunks)
    if total_bytes == 0:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Uploaded {label} '{filename}' is empty.",
        )

    try:
        content_str = raw_bytes.decode("utf-8-sig")
    except UnicodeDecodeError:
        try:
            content_str = raw_bytes.decode("latin-1")
        except Exception:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"Uploaded {label} '{filename}' contains binary content that could not be decoded.",
            )

    if not content_str.strip():
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Uploaded {label} '{filename}' is empty.",
        )

    return filename, content_str


def detect_delimiter(content_str: str, filename: str) -> str:
    """Detects CSV/TSV delimiter using extension hint, csv.Sniffer, and tab/comma fallback."""
    if filename.lower().endswith(".tsv"):
        return "\t"

    non_empty_lines = [line for line in content_str.splitlines() if line.strip()]
    sample = "\n".join(non_empty_lines[:10])
    if sample:
        try:
            dialect = csv.Sniffer().sniff(sample, delimiters=",\t;")
            if dialect.delimiter in (",", "\t", ";"):
                return dialect.delimiter
        except csv.Error:
            pass

    header = non_empty_lines[0] if non_empty_lines else ""
    if header.count("\t") > header.count(","):
        return "\t"
    return ","


def _read_non_empty_rows(content_str: str, delimiter: str) -> List[List[str]]:
    reader = csv.reader(io.StringIO(content_str), delimiter=delimiter)
    return [row for row in reader if any(cell.strip() for cell in row)]


def _parse_numeric_count(raw_cell: str, asv_id: str, sample_id: str) -> int | float:
    cleaned = raw_cell.strip()
    if cleaned == "":
        return 0
    try:
        val = float(cleaned)
    except ValueError:
        raise ValueError(
            f"Invalid non-numeric abundance value '{raw_cell}' for ASV '{asv_id}', sample '{sample_id}'."
        )
    if not math.isfinite(val):
        raise ValueError(
            f"Non-finite abundance value '{raw_cell}' for ASV '{asv_id}', sample '{sample_id}'."
        )
    if val < 0:
        raise ValueError(
            f"Negative abundance count ({val}) is not allowed (ASV '{asv_id}', sample '{sample_id}')."
        )
    return int(val) if val.is_integer() else val


def parse_abundance_table(
    content_str: str,
    filename: str,
    fasta_seq_ids: List[str],
    valid_seq_ids: List[str],
) -> Tuple[Dict[str, Any], List[Dict[str, Any]]]:
    """
    Parses an ASV abundance matrix CSV/TSV and reconciles IDs against FASTA sequences.

    Returns:
        (abundance_data, warning_records)
    Raises:
        ValueError on malformed tables, negative counts, duplicate columns/IDs, or 0 overlap.
    """
    delimiter = detect_delimiter(content_str, filename)
    rows = _read_non_empty_rows(content_str, delimiter)
    if len(rows) < 2:
        raise ValueError("Abundance table must include a header row and at least one ASV data row.")

    header = [col.strip() for col in rows[0]]
    if len(header) < 2:
        raise ValueError(
            "Abundance table must contain an ASV identifier column followed by at least one sample column."
        )

    sample_ids = header[1:]
    if any(not s for s in sample_ids):
        raise ValueError("Abundance table contains an empty sample column header.")
    if len(set(sample_ids)) != len(sample_ids):
        raise ValueError("Abundance table contains duplicate sample column names.")

    raw_counts: Dict[str, List[int | float]] = {}
    for row_idx, row in enumerate(rows[1:], start=2):
        if len(row) < len(header):
            raise ValueError(
                f"Abundance table row {row_idx} has {len(row)} columns, expected {len(header)}."
            )
        asv_id = row[0].strip()
        if not asv_id:
            raise ValueError(f"Abundance table row {row_idx} is missing an ASV identifier.")
        if asv_id in raw_counts:
            raise ValueError(f"Duplicate ASV identifier '{asv_id}' found in abundance table.")

        parsed_row = [
            _parse_numeric_count(row[col_idx + 1], asv_id, sample_ids[col_idx])
            for col_idx in range(len(sample_ids))
        ]
        raw_counts[asv_id] = parsed_row

    fasta_set = set(fasta_seq_ids)
    abundance_set = set(raw_counts.keys())
    overlap = fasta_set & abundance_set

    if not overlap:
        raise ValueError(
            "No overlapping sequence/ASV identifiers found between the FASTA file and abundance table. "
            "Ensure abundance row IDs match the FASTA header token before the first space."
        )

    warnings: List[Dict[str, Any]] = []
    extra_in_abundance = abundance_set - fasta_set
    if extra_in_abundance:
        warnings.append(
            {
                "sequence_id": "ABUNDANCE_TABLE",
                "qc_flags": ["unmatched_abundance_asvs"],
                "message": (
                    f"{len(extra_in_abundance)} ASVs in abundance table were not found in FASTA "
                    "and were excluded."
                ),
            }
        )

    valid_set = set(valid_seq_ids)
    missing_from_abundance = [sid for sid in valid_seq_ids if sid not in abundance_set]
    if missing_from_abundance:
        warnings.append(
            {
                "sequence_id": "ABUNDANCE_TABLE",
                "qc_flags": ["missing_fasta_asvs_in_abundance"],
                "message": (
                    f"{len(missing_from_abundance)} valid FASTA sequences were missing from "
                    "abundance table and treated as 0 counts."
                ),
            }
        )

    zero_vec: List[int | float] = [0] * len(sample_ids)
    reconciled_counts: Dict[str, List[int | float]] = {}
    for seq_id in fasta_seq_ids:
        if seq_id in raw_counts:
            reconciled_counts[seq_id] = raw_counts[seq_id]
        elif seq_id in valid_set:
            reconciled_counts[seq_id] = list(zero_vec)

    return {"sample_ids": sample_ids, "counts": reconciled_counts}, warnings


def _coerce_metadata_value(raw_val: str) -> Any:
    cleaned = raw_val.strip()
    if cleaned.lower() in NULL_STRINGS:
        return None
    if _INT_PATTERN.fullmatch(cleaned):
        return int(cleaned)
    if _FLOAT_PATTERN.fullmatch(cleaned):
        val = float(cleaned)
        return val if math.isfinite(val) else None
    return cleaned


def parse_metadata_table(
    content_str: str,
    filename: str,
    abundance_sample_ids: Optional[List[str]],
) -> Tuple[Optional[Dict[str, Any]], List[Dict[str, Any]]]:
    """
    Parses a sample metadata CSV/TSV and reconciles sample IDs with the abundance table.
    If no abundance table was provided, returns (None, [warning]).
    """
    if abundance_sample_ids is None:
        return None, [
            {
                "sequence_id": "METADATA_TABLE",
                "qc_flags": ["metadata_without_abundance"],
                "message": "Metadata table was provided without an abundance table and was ignored.",
            }
        ]

    delimiter = detect_delimiter(content_str, filename)
    rows = _read_non_empty_rows(content_str, delimiter)
    if len(rows) < 2:
        raise ValueError("Metadata table must include a header row and at least one sample row.")

    header = [col.strip() for col in rows[0]]
    if len(header) < 2:
        raise ValueError(
            "Metadata table must contain a sample identifier column and at least one metadata column."
        )

    columns = header[1:]
    if any(not c for c in columns):
        raise ValueError("Metadata table contains an empty column header.")
    if len(set(columns)) != len(columns):
        raise ValueError("Metadata table contains duplicate column names.")

    parsed_samples: Dict[str, Dict[str, Any]] = {}
    for row_idx, row in enumerate(rows[1:], start=2):
        if len(row) < len(header):
            raise ValueError(
                f"Metadata table row {row_idx} has {len(row)} columns, expected {len(header)}."
            )
        sample_id = row[0].strip()
        if not sample_id:
            raise ValueError(f"Metadata table row {row_idx} is missing a sample identifier.")
        if sample_id in parsed_samples:
            raise ValueError(f"Duplicate sample identifier '{sample_id}' found in metadata table.")

        parsed_samples[sample_id] = {
            columns[col_idx]: _coerce_metadata_value(row[col_idx + 1])
            for col_idx in range(len(columns))
        }

    warnings: List[Dict[str, Any]] = []
    missing_samples = [sid for sid in abundance_sample_ids if sid not in parsed_samples]
    if missing_samples:
        warnings.append(
            {
                "sequence_id": "METADATA_TABLE",
                "qc_flags": ["missing_samples_in_metadata"],
                "message": (
                    f"{len(missing_samples)} sample(s) in abundance table were missing from "
                    "metadata table; attributes set to null."
                ),
            }
        )

    reconciled_samples: Dict[str, Dict[str, Any]] = {}
    for sid in abundance_sample_ids:
        reconciled_samples[sid] = parsed_samples.get(sid, {col: None for col in columns})

    return {"columns": columns, "samples": reconciled_samples}, warnings


def compute_bray_curtis_matrix(matrix_asv_by_sample: np.ndarray) -> np.ndarray:
    """
    Computes the M x M Bray-Curtis dissimilarity matrix across M sample columns.
    All-zero sample pairs yield 0.0 (never NaN).
    """
    num_samples = matrix_asv_by_sample.shape[1]
    bc = np.zeros((num_samples, num_samples), dtype=np.float64)
    col_sums = np.sum(matrix_asv_by_sample, axis=0)

    for i in range(num_samples):
        for j in range(i + 1, num_samples):
            denom = col_sums[i] + col_sums[j]
            if denom <= 0.0:
                dist = 0.0
            else:
                shared = float(np.sum(np.minimum(matrix_asv_by_sample[:, i], matrix_asv_by_sample[:, j])))
                dist = 1.0 - (2.0 * shared / float(denom))
                dist = max(0.0, min(1.0, dist))
            bc[i, j] = dist
            bc[j, i] = dist

    return bc


def compute_jaccard_matrix(matrix_asv_by_sample: np.ndarray) -> np.ndarray:
    """
    Computes the M x M Jaccard distance matrix (presence/absence) across M sample columns.
    All-zero sample pairs yield 0.0 (never NaN).
    """
    presence = matrix_asv_by_sample > 0
    num_samples = presence.shape[1]
    jac = np.zeros((num_samples, num_samples), dtype=np.float64)

    for i in range(num_samples):
        for j in range(i + 1, num_samples):
            union = int(np.sum(presence[:, i] | presence[:, j]))
            if union == 0:
                dist = 0.0
            else:
                inter = int(np.sum(presence[:, i] & presence[:, j]))
                dist = 1.0 - (inter / union)
            jac[i, j] = dist
            jac[j, i] = dist

    return jac


def compute_pcoa_2d(
    dissimilarity_matrix: np.ndarray,
    sample_ids: List[str],
) -> Dict[str, Any]:
    """
    Computes 2D Classical MDS (PCoA) coordinates and variance explained percentages
    from a symmetric dissimilarity matrix, clipping negative eigenvalues to 0.0.
    """
    m = len(sample_ids)
    if m < 2:
        raise ValueError("PCoA requires at least 2 samples.")

    d2 = np.square(dissimilarity_matrix)
    centering = np.eye(m, dtype=np.float64) - np.full((m, m), 1.0 / m, dtype=np.float64)
    b = -0.5 * (centering @ d2 @ centering)
    b = 0.5 * (b + b.T)

    eigvals, eigvecs = np.linalg.eigh(b)
    order = np.argsort(eigvals)[::-1]
    eigvals = eigvals[order]
    eigvecs = eigvecs[:, order]

    pos_eigvals = np.maximum(eigvals, 0.0)
    total_pos_var = float(np.sum(pos_eigvals))

    # Fix deterministic eigenvector sign by largest-magnitude component for stability
    def _signed_coords(axis_idx: int) -> np.ndarray:
        if axis_idx >= m or pos_eigvals[axis_idx] <= 1e-12:
            return np.zeros(m, dtype=np.float64)
        vec = eigvecs[:, axis_idx].copy()
        max_pos = int(np.argmax(np.abs(vec)))
        if vec[max_pos] < 0:
            vec = -vec
        return vec * math.sqrt(float(pos_eigvals[axis_idx]))

    pc1_coords = _signed_coords(0)
    pc2_coords = _signed_coords(1) if m >= 3 else np.zeros(m, dtype=np.float64)

    pc1_pct = (float(pos_eigvals[0]) / total_pos_var * 100.0) if total_pos_var > 1e-12 else 0.0
    pc2_pct = (
        (float(pos_eigvals[1]) / total_pos_var * 100.0)
        if m >= 3 and total_pos_var > 1e-12
        else 0.0
    )

    coordinates = [
        {
            "sample_id": sample_ids[i],
            "pc1": round(float(pc1_coords[i]), 6),
            "pc2": round(float(pc2_coords[i]), 6),
        }
        for i in range(m)
    ]

    return {
        "pc1_pct": round(pc1_pct, 2),
        "pc2_pct": round(pc2_pct, 2),
        "coordinates": coordinates,
    }


def _log_comb(a: int, b: int) -> float:
    """Computes ln(C(a, b)) safely via math.lgamma without integer overflow."""
    return math.lgamma(a + 1) - math.lgamma(b + 1) - math.lgamma(a - b + 1)


def compute_rarefaction_curves(
    sample_ids: List[str],
    m_counts: np.ndarray,
    mode: str,
    num_points: int = 20,
) -> Optional[Dict[str, Any]]:
    """
    Computes exact analytical Hurlbert (1971) rarefaction curves for all samples
    with total reads > 0 when mode == 'abundance_weighted'. Returns None otherwise.
    """
    if mode != "abundance_weighted" or len(sample_ids) == 0:
        return None

    curves: List[Dict[str, Any]] = []
    for j, sample_id in enumerate(sample_ids):
        col = m_counts[:, j] if m_counts.shape[0] > 0 else np.zeros(0, dtype=np.float64)
        counts_int = [int(round(float(v))) for v in col if float(v) > 0.0]
        counts_int = [c for c in counts_int if c > 0]
        total_n = sum(counts_int)
        s_obs = len(counts_int)

        if total_n <= 0 or s_obs == 0:
            continue

        n_steps = min(num_points, total_n + 1)
        depths = sorted({int(round(float(x))) for x in np.linspace(0, total_n, n_steps)})
        if 0 not in depths:
            depths.insert(0, 0)
        if total_n not in depths:
            depths.append(total_n)

        points: List[Dict[str, Any]] = []
        for m in depths:
            if m <= 0:
                expected = 0.0
            elif m >= total_n:
                expected = float(s_obs)
            else:
                log_denom = _log_comb(total_n, m)
                expected_sum = 0.0
                for n_i in counts_int:
                    rem = total_n - n_i
                    if rem < m:
                        # Absence probability is 0, so expected presence is 1.0
                        expected_sum += 1.0
                    else:
                        prob_absent = math.exp(_log_comb(rem, m) - log_denom)
                        expected_sum += 1.0 - prob_absent
                expected = max(0.0, min(float(s_obs), expected_sum))

            points.append({"depth": int(m), "expected_asvs": round(expected, 4)})

        curves.append(
            {
                "sample_id": sample_id,
                "total_reads": int(total_n),
                "observed_asvs": int(s_obs),
                "points": points,
            }
        )

    if not curves:
        return None

    min_sample_depth = min(c["total_reads"] for c in curves)
    return {
        "min_sample_depth": int(min_sample_depth),
        "curves": curves,
    }


def compute_novel_clusters(
    active_seqs: List[Dict[str, Any]],
    sample_ids: List[str],
    m_counts: np.ndarray,
) -> List[Dict[str, Any]]:
    """
    Groups non-invalid sequences with non-null extras.novelty.putative_novel_genus
    into cluster summaries synchronized with the current threshold tau.
    """
    clusters: Dict[str, Dict[str, Any]] = {}

    for i, seq in enumerate(active_seqs):
        novelty = (seq.get("extras") or {}).get("novelty") or {}
        raw_cluster = novelty.get("putative_novel_genus")
        if raw_cluster is None or str(raw_cluster).strip() == "":
            continue

        cluster_id = str(raw_cluster).strip()
        row_counts = m_counts[i, :] if m_counts.shape[0] > i else np.zeros(len(sample_ids))
        seq_reads = float(np.sum(row_counts))

        assigned_above_genus = [
            str(item["taxon"])
            for item in (seq.get("lineage") or [])
            if isinstance(item, dict)
            and item.get("rank") != "genus"
            and item.get("assigned")
            and item.get("taxon")
        ]
        lineage_str = " > ".join(assigned_above_genus) if assigned_above_genus else "Unassigned"

        knn_val = novelty.get("knn_1nn_similarity")
        knn_float: Optional[float] = None
        if knn_val is not None:
            try:
                f = float(knn_val)
                if math.isfinite(f):
                    knn_float = f
            except (TypeError, ValueError):
                pass

        entry = clusters.get(cluster_id)
        if entry is None:
            entry = {
                "cluster_id": cluster_id,
                "asv_count": 0,
                "asv_ids": [],
                "total_reads": 0.0,
                "_knn_values": [],
                "_lineage_candidates": [],
                "sample_distribution": {},
            }
            clusters[cluster_id] = entry

        entry["asv_count"] += 1
        entry["asv_ids"].append(str(seq["id"]))
        entry["total_reads"] += seq_reads
        if knn_float is not None:
            entry["_knn_values"].append(knn_float)
        entry["_lineage_candidates"].append((len(assigned_above_genus), lineage_str))

        for j, sid in enumerate(sample_ids):
            val = float(row_counts[j]) if j < len(row_counts) else 0.0
            if val > 0.0:
                entry["sample_distribution"][sid] = entry["sample_distribution"].get(sid, 0.0) + val

    result: List[Dict[str, Any]] = []
    for entry in clusters.values():
        knn_vals = entry.pop("_knn_values")
        lin_candidates = entry.pop("_lineage_candidates")
        mean_knn = round(sum(knn_vals) / len(knn_vals), 6) if knn_vals else None
        # Pick the deepest assigned lineage among member ASVs
        nearest_lineage = max(lin_candidates, key=lambda x: x[0])[1] if lin_candidates else "Unassigned"

        total_r = float(entry["total_reads"])
        total_r_out: int | float = int(total_r) if total_r.is_integer() else round(total_r, 4)

        clean_dist: Dict[str, int | float] = {}
        for sid, val in entry["sample_distribution"].items():
            clean_dist[sid] = int(val) if float(val).is_integer() else round(float(val), 4)

        result.append(
            {
                "cluster_id": entry["cluster_id"],
                "asv_count": entry["asv_count"],
                "asv_ids": entry["asv_ids"],
                "total_reads": total_r_out,
                "mean_knn_similarity": mean_knn,
                "nearest_lineage": nearest_lineage,
                "sample_distribution": clean_dist,
            }
        )

    result.sort(key=lambda c: (-float(c["total_reads"]), -int(c["asv_count"]), c["cluster_id"]))
    return result


class BiodiversityService:
    """Orchestrates computation of Alpha diversity, Relative Abundance, and Beta diversity."""

    @classmethod
    def compute_biodiversity_payload(
        cls,
        run_id: str,
        sequences: List[Dict[str, Any]],
        ranks: List[str],
        tau: float,
        abundance_data: Optional[Dict[str, Any]] = None,
        metadata_data: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        """
        Computes the full biodiversity analysis payload synchronized with the active
        Contract v1.0 classification results and threshold tau.
        """
        active_seqs = [s for s in sequences if s.get("status") != "invalid_input"]

        if abundance_data is not None:
            mode = "abundance_weighted"
            sample_ids = list(abundance_data.get("sample_ids") or [])
            counts_map = abundance_data.get("counts") or {}
            if len(active_seqs) > 0 and len(sample_ids) > 0:
                m_counts = np.array(
                    [counts_map.get(s["id"], [0.0] * len(sample_ids)) for s in active_seqs],
                    dtype=np.float64,
                )
            else:
                m_counts = np.zeros((len(active_seqs), len(sample_ids)), dtype=np.float64)
        else:
            mode = "unweighted_asv"
            sample_ids = ["all_sequences"]
            m_counts = np.ones((len(active_seqs), 1), dtype=np.float64)

        # Precompute per-sequence taxonomic lookups and novelty indicators
        statuses: List[str] = []
        lineage_maps: List[Dict[str, Dict[str, Any]]] = []
        is_novel_list: List[bool] = []
        for s in active_seqs:
            statuses.append(str(s.get("status") or "unassigned"))
            lmap = {
                item["rank"]: item
                for item in (s.get("lineage") or [])
                if isinstance(item, dict) and "rank" in item
            }
            lineage_maps.append(lmap)
            novel_genus = ((s.get("extras") or {}).get("novelty") or {}).get("putative_novel_genus")
            is_novel_list.append(novel_genus is not None and str(novel_genus).strip() != "")

        # 1. Alpha Diversity (per sample)
        alpha_rows: List[Dict[str, Any]] = []
        for j, sample_id in enumerate(sample_ids):
            col = m_counts[:, j] if len(active_seqs) > 0 else np.zeros(0, dtype=np.float64)
            pos_indices = np.where(col > 0)[0]
            s_richness = int(len(pos_indices))
            pos_counts = col[pos_indices]
            total_reads_val = float(np.sum(pos_counts)) if s_richness > 0 else 0.0
            total_reads_out: int | float = (
                int(total_reads_val) if total_reads_val.is_integer() else round(total_reads_val, 4)
            )

            # Unique assigned genera (genus rank assigned == True and taxon non-null)
            assigned_genera_set = set()
            novel_asv_count = 0
            novel_reads = 0.0
            unassigned_reads = 0.0

            for idx in pos_indices:
                i = int(idx)
                count_val = float(col[i])
                genus_item = lineage_maps[i].get("genus")
                if genus_item and genus_item.get("assigned") and genus_item.get("taxon"):
                    assigned_genera_set.add(str(genus_item["taxon"]))
                if is_novel_list[i]:
                    novel_asv_count += 1
                    novel_reads += count_val
                if statuses[i] == "unassigned":
                    unassigned_reads += count_val

            if total_reads_val <= 0.0 or s_richness == 0:
                shannon = 0.0
                simpson = 0.0
                pielou = None
                novel_read_fraction = 0.0
                unassigned_read_fraction = 0.0
            else:
                if s_richness <= 1:
                    shannon = 0.0
                    simpson = 0.0
                    pielou = None
                else:
                    probs = pos_counts / total_reads_val
                    shannon = float(-np.sum(probs * np.log(probs)))
                    simpson = float(1.0 - np.sum(np.square(probs)))
                    pielou = float(shannon / math.log(s_richness))

                novel_read_fraction = novel_reads / total_reads_val
                unassigned_read_fraction = unassigned_reads / total_reads_val

            alpha_rows.append(
                {
                    "sample_id": sample_id,
                    "total_reads": total_reads_out,
                    "observed_asvs": s_richness,
                    "assigned_genera": len(assigned_genera_set),
                    "shannon": round(shannon, 6),
                    "simpson": round(simpson, 6),
                    "pielou_evenness": round(pielou, 6) if pielou is not None else None,
                    "novel_asv_count": novel_asv_count,
                    "novel_read_fraction": round(novel_read_fraction, 6),
                    "unassigned_read_fraction": round(unassigned_read_fraction, 6),
                }
            )

        # 2. Taxonomic Relative Abundance (per PR2 rank)
        active_ranks = [r for r in TARGET_PR2_RANKS if not ranks or r in ranks]
        if not active_ranks:
            active_ranks = list(ranks)

        by_rank: Dict[str, Any] = {}
        for rank in active_ranks:
            per_sample_raw: List[Dict[str, float]] = []
            assigned_taxon_totals: Dict[str, float] = {}
            has_novel_bucket = False
            has_unassigned_bucket = False

            for j in range(len(sample_ids)):
                col = m_counts[:, j] if len(active_seqs) > 0 else np.zeros(0, dtype=np.float64)
                total_j = float(np.sum(col[col > 0]))
                bucket_counts: Dict[str, float] = {}

                if total_j > 0.0:
                    for i in range(len(active_seqs)):
                        val = float(col[i])
                        if val <= 0.0:
                            continue
                        entry = lineage_maps[i].get(rank)
                        if entry and entry.get("assigned") and entry.get("taxon"):
                            label = str(entry["taxon"])
                            bucket_counts[label] = bucket_counts.get(label, 0.0) + val
                        elif rank == "genus" and is_novel_list[i]:
                            has_novel_bucket = True
                            bucket_counts["Putative Novel Genus"] = (
                                bucket_counts.get("Putative Novel Genus", 0.0) + val
                            )
                        else:
                            has_unassigned_bucket = True
                            bucket_counts["Unassigned"] = bucket_counts.get("Unassigned", 0.0) + val

                props = {
                    k: (v / total_j if total_j > 0.0 else 0.0)
                    for k, v in bucket_counts.items()
                }
                per_sample_raw.append(props)

                for k, prop in props.items():
                    if k not in ("Putative Novel Genus", "Unassigned"):
                        assigned_taxon_totals[k] = assigned_taxon_totals.get(k, 0.0) + prop

            sorted_assigned = sorted(
                assigned_taxon_totals.items(),
                key=lambda kv: (-kv[1], kv[0]),
            )
            top_taxa = [name for name, _ in sorted_assigned[:10]]
            top_set = set(top_taxa)
            has_other = any(name not in top_set for name, _ in sorted_assigned[10:])

            taxa_order = list(top_taxa)
            if has_other:
                taxa_order.append("Other")
            if has_novel_bucket:
                taxa_order.append("Putative Novel Genus")
            if has_unassigned_bucket:
                taxa_order.append("Unassigned")

            sample_entries: List[Dict[str, Any]] = []
            for j, sample_id in enumerate(sample_ids):
                raw_props = per_sample_raw[j]
                grouped_props: Dict[str, float] = {}
                other_sum = 0.0
                for k, prop in raw_props.items():
                    if k in top_set or k in ("Putative Novel Genus", "Unassigned"):
                        grouped_props[k] = round(prop, 6)
                    else:
                        other_sum += prop
                if has_other and other_sum > 0.0:
                    grouped_props["Other"] = round(other_sum, 6)
                for taxon in taxa_order:
                    grouped_props.setdefault(taxon, 0.0)

                sample_entries.append(
                    {
                        "sample_id": sample_id,
                        "proportions": grouped_props,
                    }
                )

            by_rank[rank] = {
                "taxa": taxa_order,
                "samples": sample_entries,
            }

        # 3. Beta Diversity & 2D PCoA (>= 2 non-empty samples)
        non_empty_indices = [
            j for j, row in enumerate(alpha_rows) if float(row["total_reads"]) > 0.0
        ]
        beta_diversity: Optional[Dict[str, Any]] = None
        if len(non_empty_indices) >= 2 and len(active_seqs) > 0:
            sub_ids = [sample_ids[j] for j in non_empty_indices]
            sub_matrix = m_counts[:, non_empty_indices]
            bc_mat = compute_bray_curtis_matrix(sub_matrix)
            jac_mat = compute_jaccard_matrix(sub_matrix)
            pcoa = compute_pcoa_2d(bc_mat, sub_ids)

            beta_diversity = {
                "sample_ids": sub_ids,
                "bray_curtis": [[round(float(v), 6) for v in row] for row in bc_mat],
                "jaccard": [[round(float(v), 6) for v in row] for row in jac_mat],
                "pcoa": pcoa,
            }

        # 4. Analytical Hurlbert Rarefaction Curves (when mode == 'abundance_weighted')
        rarefaction_curves = compute_rarefaction_curves(sample_ids, m_counts, mode)

        # 5. Putative Novel Genus Clusters (both weighted & unweighted modes)
        novel_clusters = compute_novel_clusters(active_seqs, sample_ids, m_counts)

        # 6. Per-ASV total read weights for downstream taxonomy hierarchy & quadrant charts
        asv_read_totals: Dict[str, int | float] = {}
        for i, s in enumerate(active_seqs):
            tot = float(np.sum(m_counts[i, :])) if m_counts.shape[0] > i else 0.0
            asv_read_totals[str(s["id"])] = int(tot) if tot.is_integer() else round(tot, 4)

        payload = {
            "run_id": run_id,
            "threshold_tau": tau,
            "mode": mode,
            "sample_ids": sample_ids,
            "asv_read_totals": asv_read_totals,
            "alpha_diversity": alpha_rows,
            "relative_abundance": {
                "ranks": active_ranks,
                "by_rank": by_rank,
            },
            "beta_diversity": beta_diversity,
            "rarefaction_curves": rarefaction_curves,
            "novel_clusters": novel_clusters,
            "metadata_columns": list((metadata_data or {}).get("columns") or []),
            "sample_metadata": dict((metadata_data or {}).get("samples") or {}),
        }
        return sanitize_json_numbers(payload)
