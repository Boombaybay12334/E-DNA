"""
Comprehensive unit & API tests for the Biodiversity Analysis module:
- Exact math for Shannon, Simpson, Pielou's evenness, Bray-Curtis, Jaccard, and 2D PCoA
- Edge cases: single-ASV sample (no NaN), 0-read sample, 2-sample PCoA, negative counts,
  unmatched ASV warnings, 0-overlap 400 error, TSV vs CSV parsing with BOM, metadata sync
- POST /api/runs/{run_id}/reapply-threshold automatic biodiversity recalculation
- FASTA-only unweighted fallback and on-the-fly computation for older classified runs
"""

import io
import json
import math
from unittest.mock import patch

import httpx
import numpy as np
import pytest

from app.config import settings
from app.database.models import BiodiversityAnalysisModel
from app.services.biodiversity_service import (
    BiodiversityService,
    compute_bray_curtis_matrix,
    compute_jaccard_matrix,
    compute_pcoa_2d,
    compute_rarefaction_curves,
    parse_abundance_table,
    parse_metadata_table,
)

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


def _make_seq_result(
    seq_id: str,
    genus_taxon: str | None,
    genus_conf: float,
    root_conf: float = 0.99,
    tau: float = 0.60,
    novel_genus: str | None = None,
) -> dict:
    confs = [root_conf, 0.98, 0.97, 0.96, 0.95, 0.94, 0.92, genus_conf]
    taxa = [
        "Eukaryota",
        "TSAR",
        "Alveolata",
        "Dinoflagellata",
        "Dinophyceae",
        "Peridiniales",
        "Protoperidiniaceae",
        genus_taxon,
    ]
    lineage = []
    assigned_depth = 0
    stopped = False
    for rank, taxon, conf in zip(PR2_RANKS, taxa, confs):
        if not stopped and taxon is not None and conf >= tau:
            assigned = True
            assigned_depth += 1
        else:
            assigned = False
            stopped = True
        lineage.append(
            {
                "rank": rank,
                "taxon": taxon,
                "confidence": conf,
                "assigned": assigned,
            }
        )

    if assigned_depth == len(PR2_RANKS):
        status_str = "assigned_full"
        deepest_rank = PR2_RANKS[-1]
        deepest_taxon = lineage[-1]["taxon"]
    elif assigned_depth > 0:
        status_str = "assigned_partial"
        deepest_rank = PR2_RANKS[assigned_depth - 1]
        deepest_taxon = lineage[assigned_depth - 1]["taxon"]
    else:
        status_str = "unassigned"
        deepest_rank = None
        deepest_taxon = None

    item = {
        "id": seq_id,
        "length": 240,
        "status": status_str,
        "assigned_depth": assigned_depth,
        "deepest_rank": deepest_rank,
        "deepest_taxon": deepest_taxon,
        "lineage": lineage,
        "warnings": [],
    }
    if novel_genus is not None:
        item["extras"] = {
            "novelty": {
                "score": 0.95,
                "knn_1nn_similarity": 0.55,
                "putative_novel_genus": novel_genus,
            }
        }
    return item


def test_alpha_and_beta_exact_math():
    """Verify exact Shannon, Simpson, Pielou, Bray-Curtis, Jaccard, and 2D PCoA math."""
    seqs = [
        _make_seq_result("ASV_1", "GenusA", 0.90),
        _make_seq_result("ASV_2", "GenusB", 0.85),
        _make_seq_result("ASV_3", "GenusA", 0.40, novel_genus="Novel_Gen_1"),  # partial (depth=7)
        _make_seq_result("ASV_4", None, 0.20, root_conf=0.30),  # unassigned (depth=0)
    ]
    abundance_data = {
        "sample_ids": ["S1", "S2", "S3"],
        "counts": {
            "ASV_1": [50, 10, 0],
            "ASV_2": [30, 20, 0],
            "ASV_3": [20, 0, 100],
            "ASV_4": [0, 70, 0],
        },
    }
    metadata_data = {
        "columns": ["site", "depth"],
        "samples": {
            "S1": {"site": "Coastal", "depth": 5},
            "S2": {"site": "Offshore", "depth": 50},
            "S3": {"site": "Deep", "depth": 200},
        },
    }

    payload = BiodiversityService.compute_biodiversity_payload(
        run_id="run-math",
        sequences=seqs,
        ranks=PR2_RANKS,
        tau=0.60,
        abundance_data=abundance_data,
        metadata_data=metadata_data,
    )
    assert payload["mode"] == "abundance_weighted"

    s1 = payload["alpha_diversity"][0]
    assert s1["total_reads"] == 100
    assert s1["observed_asvs"] == 3
    assert s1["assigned_genera"] == 2  # GenusA, GenusB
    expected_shannon_s1 = -(0.5 * math.log(0.5) + 0.3 * math.log(0.3) + 0.2 * math.log(0.2))
    expected_simpson_s1 = 1.0 - (0.5**2 + 0.3**2 + 0.2**2)
    expected_pielou_s1 = expected_shannon_s1 / math.log(3)
    assert s1["shannon"] == pytest.approx(expected_shannon_s1, abs=1e-5)
    assert s1["simpson"] == pytest.approx(expected_simpson_s1, abs=1e-5)
    assert s1["pielou_evenness"] == pytest.approx(expected_pielou_s1, abs=1e-5)
    assert s1["novel_asv_count"] == 1
    assert s1["novel_read_fraction"] == pytest.approx(0.20, abs=1e-5)
    assert s1["unassigned_read_fraction"] == pytest.approx(0.0, abs=1e-5)

    # S3 is single-ASV sample (only ASV_3 = 100 reads) -> no NaN!
    s3 = payload["alpha_diversity"][2]
    assert s3["observed_asvs"] == 1
    assert s3["shannon"] == 0.0
    assert s3["simpson"] == 0.0
    assert s3["pielou_evenness"] is None
    assert s3["novel_read_fraction"] == 1.0

    # S2 has 70 unassigned reads out of 100
    s2 = payload["alpha_diversity"][1]
    assert s2["unassigned_read_fraction"] == pytest.approx(0.70, abs=1e-5)

    # Verify Beta matrices (S1 vs S2: min=(10+20+0+0)=30, denom=200 => BC=0.70; Jaccard: |inter|=2, |union|=4 => 0.50)
    beta = payload["beta_diversity"]
    assert beta is not None
    assert beta["bray_curtis"][0][1] == pytest.approx(0.70, abs=1e-5)
    assert beta["bray_curtis"][1][0] == pytest.approx(0.70, abs=1e-5)
    assert beta["bray_curtis"][0][0] == 0.0
    assert beta["jaccard"][0][1] == pytest.approx(0.50, abs=1e-5)
    assert beta["pcoa"]["pc1_pct"] + beta["pcoa"]["pc2_pct"] == pytest.approx(100.0, abs=0.1)


def test_edge_cases_zero_reads_two_samples_and_no_nan():
    """Verify 0-read samples, 2-sample PCoA, and JSON serialization never emit NaN/Infinity."""
    seqs = [
        _make_seq_result("ASV_1", "GenusA", 0.90),
        _make_seq_result("ASV_2", "GenusB", 0.90),
    ]
    abundance_data = {
        "sample_ids": ["S1", "S_EMPTY", "S2"],
        "counts": {
            "ASV_1": [10, 0, 0],
            "ASV_2": [0, 0, 10],
        },
    }
    payload = BiodiversityService.compute_biodiversity_payload(
        run_id="run-edge",
        sequences=seqs,
        ranks=PR2_RANKS,
        tau=0.60,
        abundance_data=abundance_data,
    )

    # Ensure strict JSON serialization succeeds with allow_nan=False
    serialized = json.dumps(payload, allow_nan=False)
    assert "NaN" not in serialized
    assert "Infinity" not in serialized

    empty_alpha = payload["alpha_diversity"][1]
    assert empty_alpha["total_reads"] == 0
    assert empty_alpha["shannon"] == 0.0
    assert empty_alpha["pielou_evenness"] is None

    # Only 2 non-empty samples -> 2-sample PCoA returns pc2=0.0 and pc2_pct=0.0
    beta = payload["beta_diversity"]
    assert beta is not None
    assert beta["sample_ids"] == ["S1", "S2"]
    assert beta["pcoa"]["pc2_pct"] == 0.0
    assert all(pt["pc2"] == 0.0 for pt in beta["pcoa"]["coordinates"])

    # Direct all-zero matrix guard
    zero_mat = np.zeros((2, 2), dtype=np.float64)
    assert np.all(compute_bray_curtis_matrix(zero_mat) == 0.0)
    assert np.all(compute_jaccard_matrix(zero_mat) == 0.0)
    pcoa_zero = compute_pcoa_2d(zero_mat, ["A", "B"])
    assert pcoa_zero["pc1_pct"] == 0.0
    assert pcoa_zero["pc2_pct"] == 0.0


def test_parse_csv_and_tsv_reconciliation_and_errors():
    """Verify BOM CSV, TSV parsing, negative count rejection, 0-overlap rejection, and warnings."""
    fasta_ids = ["ASV_1", "ASV_2", "ASV_BAD"]
    valid_ids = ["ASV_1", "ASV_2"]

    # TSV with extra ASV and missing ASV_2
    tsv_text = "#OTU ID\tSampleA\tSampleB\nASV_1\t15.0\t25\nASV_EXTRA\t9\t1\n"
    ab_data, ab_warn = parse_abundance_table(tsv_text, "counts.tsv", fasta_ids, valid_ids)
    assert ab_data["sample_ids"] == ["SampleA", "SampleB"]
    assert ab_data["counts"]["ASV_1"] == [15, 25]
    assert ab_data["counts"]["ASV_2"] == [0, 0]
    assert "ASV_EXTRA" not in ab_data["counts"]
    assert len(ab_warn) == 2

    # Metadata with UTF-8 BOM and missing SampleB
    csv_meta = "\ufeffsample_id,site,depth\nSampleA,Reef,12.5\n"
    md_data, md_warn = parse_metadata_table(csv_meta, "meta.csv", ["SampleA", "SampleB"])
    assert md_data is not None
    assert md_data["samples"]["SampleA"] == {"site": "Reef", "depth": 12.5}
    assert md_data["samples"]["SampleB"] == {"site": None, "depth": None}
    assert len(md_warn) == 1

    # Negative count rejected
    with pytest.raises(ValueError, match="Negative abundance"):
        parse_abundance_table("asv_id,S1\nASV_1,-5\n", "bad.csv", fasta_ids, valid_ids)

    # Zero overlap rejected
    with pytest.raises(ValueError, match="No overlapping"):
        parse_abundance_table("asv_id,S1\nUNKNOWN_ASV,10\n", "no_overlap.csv", fasta_ids, valid_ids)

    # Metadata without abundance warns & ignores
    ignored_md, ignored_warn = parse_metadata_table("sample_id,site\nS1,Bay\n", "m.csv", None)
    assert ignored_md is None
    assert len(ignored_warn) == 1


def test_post_runs_with_abundance_metadata_and_reapply_threshold_sync(client, db_session, monkeypatch):
    """
    End-to-end test:
    1) POST /api/runs with FASTA + abundance TSV + metadata CSV + mocked ML service
    2) Verify reconciliation warnings persisted & GET /api/runs/{run_id}/biodiversity returns weighted metrics
    3) POST /api/runs/{run_id}/reapply-threshold with higher tau (0.90) updates assigned_genera & relative_abundance
    """
    monkeypatch.setattr(settings, "ML_SERVICE_URL", "https://example-ml.ngrok-free.dev")

    fasta_bytes = (
        ">ASV_1\n" + ("ACGT" * 60) + "\n"
        ">ASV_2\n" + ("TGCA" * 60) + "\n"
    ).encode("utf-8")
    abundance_tsv = (
        "asv_id\tSample_1\tSample_2\n"
        "ASV_1\t80\t20\n"
        "ASV_2\t20\t80\n"
        "ASV_NOT_IN_FASTA\t5\t5\n"
    ).encode("utf-8")
    metadata_csv = (
        "sample_id,site,depth_m\n"
        "Sample_1,Shelf,10\n"
        "Sample_2,Slope,150\n"
    ).encode("utf-8")

    async def fake_post(self, url, *, files=None, data=None, headers=None, **kwargs):
        run_id = data["run_id"]
        tau_val = float(data["tau"])
        payload = {
            "contract_version": "1.0",
            "run": {
                "run_id": run_id,
                "created_utc": "2026-12-06T12:00:00Z",
                "model": {"name": "RiNALMo-HierAttn-Ens3", "version": "1.0.0", "code_commit": None},
                "reference": {"name": "PR2", "version": "5.0.0", "subset": "18S V4"},
                "marker": {"gene": "18S rRNA", "region": "V4"},
                "ranks": PR2_RANKS,
                "threshold": {"tau": tau_val, "rule": "consecutive prefix >= tau"},
                "confidence_semantics": "calibrated probability",
            },
            "sequences": [
                _make_seq_result("ASV_1", "Protoperidinium", 0.95, tau=tau_val),
                _make_seq_result("ASV_2", "Thalassiosira", 0.72, tau=tau_val),
            ],
            "summary": {
                "n_sequences": 2,
                "n_by_status": {"assigned_full": 2},
                "n_by_deepest_rank": {"genus": 2},
            },
        }
        return httpx.Response(200, json=payload, request=httpx.Request("POST", url))

    with patch("httpx.AsyncClient.post", new=fake_post):
        resp = client.post(
            "/api/runs",
            files={
                "file": ("run.fasta", io.BytesIO(fasta_bytes), "text/plain"),
                "abundance_file": ("abundance.tsv", io.BytesIO(abundance_tsv), "text/tab-separated-values"),
                "metadata_file": ("metadata.csv", io.BytesIO(metadata_csv), "text/csv"),
            },
            data={"threshold_tau": "0.60"},
        )

    assert resp.status_code == 201
    run_data = resp.json()
    run_id = run_data["run_id"]
    assert run_data["classification_status"] == "completed"
    # Warning for ASV_NOT_IN_FASTA excluded
    assert any("not found in FASTA" in w["message"] for w in run_data["warnings"])

    bio_resp = client.get(f"/api/runs/{run_id}/biodiversity")
    assert bio_resp.status_code == 200
    bio = bio_resp.json()
    assert bio["mode"] == "abundance_weighted"
    assert bio["alpha_diversity"][0]["assigned_genera"] == 2
    assert bio["beta_diversity"] is not None
    assert bio["metadata_columns"] == ["site", "depth_m"]
    assert bio["sample_metadata"]["Sample_1"]["site"] == "Shelf"

    # Reapply threshold tau = 0.90 -> ASV_2 (genus conf 0.72) drops below tau!
    reapply_resp = client.post(
        f"/api/runs/{run_id}/reapply-threshold",
        json={"threshold_tau": 0.90},
    )
    assert reapply_resp.status_code == 200

    bio_updated = client.get(f"/api/runs/{run_id}/biodiversity").json()
    assert bio_updated["threshold_tau"] == 0.90
    assert bio_updated["alpha_diversity"][0]["assigned_genera"] == 1  # only Protoperidinium
    genus_props_s1 = bio_updated["relative_abundance"]["by_rank"]["genus"]["samples"][0]["proportions"]
    assert genus_props_s1["Protoperidinium"] == pytest.approx(0.80, abs=1e-5)
    assert genus_props_s1["Unassigned"] == pytest.approx(0.20, abs=1e-5)

    # Confirm persisted in DB
    db_bio = db_session.query(BiodiversityAnalysisModel).filter_by(run_id=run_id).first()
    assert db_bio is not None
    assert db_bio.has_abundance_table is True
    assert db_bio.has_metadata_table is True


def test_post_runs_zero_overlap_returns_400(client):
    """Verify 0 overlapping ASVs between FASTA and abundance table returns HTTP 400."""
    fasta_bytes = (">ASV_1\n" + ("ACGT" * 60) + "\n").encode("utf-8")
    abundance_csv = b"asv_id,Sample_1\nOTHER_ASV,10\n"
    resp = client.post(
        "/api/runs",
        files={
            "file": ("run.fasta", io.BytesIO(fasta_bytes), "text/plain"),
            "abundance_file": ("ab.csv", io.BytesIO(abundance_csv), "text/csv"),
        },
    )
    assert resp.status_code == 400
    assert "overlapping" in resp.json()["detail"].lower()


def test_older_classified_run_computes_unweighted_biodiversity_on_the_fly(client, db_session):
    """Verify FASTA-only run with attached classification (no biodiversity row) computes unweighted mode."""
    fasta_bytes = (">ASV_0001\n" + ("ACGT" * 60) + "\n").encode("utf-8")
    create_resp = client.post(
        "/api/runs",
        files={"file": ("legacy.fasta", io.BytesIO(fasta_bytes), "text/plain")},
    )
    assert create_resp.status_code == 201
    run_id = create_resp.json()["run_id"]

    # Attach synthetic fixture payload directly (simulating an older classified run without biodiversity row)
    import os
    fixture_path = os.path.abspath(
        os.path.join(os.path.dirname(__file__), "..", "..", "contract", "example_result.json")
    )
    with open(fixture_path, "r", encoding="utf-8") as f:
        fixture = json.load(f)
    attach_resp = client.post(f"/api/runs/{run_id}/results", json=fixture)
    assert attach_resp.status_code == 201

    assert db_session.query(BiodiversityAnalysisModel).filter_by(run_id=run_id).first() is None

    bio_resp = client.get(f"/api/runs/{run_id}/biodiversity")
    assert bio_resp.status_code == 200
    bio = bio_resp.json()
    assert bio["mode"] == "unweighted_asv"
    assert bio["sample_ids"] == ["all_sequences"]
    assert bio["beta_diversity"] is None
    # example_result.json has 4 non-invalid sequences (2 invalid_input excluded)
    assert bio["alpha_diversity"][0]["observed_asvs"] == 4
    assert bio["alpha_diversity"][0]["total_reads"] == 4
    assert bio["rarefaction_curves"] is None
    assert bio["novel_clusters"] == []


def test_hurlbert_rarefaction_math_and_large_read_counts():
    """Verify Hurlbert E[S_m] boundary conditions, monotonicity, and 100,000+ read overflow safety."""
    # Sample 1: [50, 30, 20] (N=100, S=3); Sample 2: [120000, 30000, 10000, 5] (N=160005, S=4)
    m_counts = np.array(
        [
            [50.0, 120000.0],
            [30.0, 30000.0],
            [20.0, 10000.0],
            [0.0, 5.0],
        ],
        dtype=np.float64,
    )
    rare = compute_rarefaction_curves(["S_SMALL", "S_TALL"], m_counts, mode="abundance_weighted")
    assert rare is not None
    assert rare["min_sample_depth"] == 100
    assert len(rare["curves"]) == 2

    c_small, c_tall = rare["curves"]
    assert c_small["points"][0] == {"depth": 0, "expected_asvs": 0.0}
    assert c_small["points"][-1] == {"depth": 100, "expected_asvs": 3.0}
    # Strictly non-decreasing across depths
    vals_small = [p["expected_asvs"] for p in c_small["points"]]
    assert all(vals_small[k] <= vals_small[k + 1] for k in range(len(vals_small) - 1))

    # Large Tara-scale read count (160,005 reads) must not overflow and must hit S_obs at N
    assert c_tall["total_reads"] == 160005
    assert c_tall["points"][0] == {"depth": 0, "expected_asvs": 0.0}
    assert c_tall["points"][-1] == {"depth": 160005, "expected_asvs": 4.0}
    vals_tall = [p["expected_asvs"] for p in c_tall["points"]]
    assert all(math.isfinite(v) for v in vals_tall)
    assert all(vals_tall[k] <= vals_tall[k + 1] for k in range(len(vals_tall) - 1))

    # Unweighted mode must return None
    assert compute_rarefaction_curves(["all_sequences"], np.ones((3, 1)), mode="unweighted_asv") is None


def test_novel_clusters_grouping_sorting_and_threshold_sync(client, monkeypatch):
    """Verify novel_clusters grouping/sorting/sample_distribution and sync on reapply-threshold."""
    monkeypatch.setattr(settings, "ML_SERVICE_URL", "https://example-ml.ngrok-free.dev")

    fasta_bytes = (
        ">ASV_N1\n" + ("ACGT" * 60) + "\n"
        ">ASV_N2\n" + ("TGCA" * 60) + "\n"
        ">ASV_N3\n" + ("GGCC" * 60) + "\n"
        ">ASV_KNOWN\n" + ("AATT" * 60) + "\n"
    ).encode("utf-8")
    abundance_csv = (
        "asv_id,S1,S2\n"
        "ASV_N1,5,0\n"
        "ASV_N2,10,15\n"
        "ASV_N3,50,50\n"
        "ASV_KNOWN,20,20\n"
    ).encode("utf-8")

    def _custom_seq(seq_id: str, novel_cluster: str | None, family_conf: float, tau_val: float):
        confs = [0.99, 0.96, 0.93, 0.88, 0.82, 0.78, family_conf, 0.35]
        taxa = [
            "Eukaryota",
            "TSAR",
            "Alveolata",
            "Dinoflagellata",
            "Dinophyceae",
            "Peridiniales",
            "Protoperidiniaceae",
            None,
        ]
        lineage = []
        depth = 0
        stopped = False
        for rank, taxon, conf in zip(PR2_RANKS, taxa, confs):
            if not stopped and taxon is not None and conf >= tau_val:
                assigned = True
                depth += 1
            else:
                assigned = False
                stopped = True
            lineage.append({"rank": rank, "taxon": taxon, "confidence": conf, "assigned": assigned})
        item = {
            "id": seq_id,
            "length": 240,
            "status": "assigned_partial" if depth > 0 else "unassigned",
            "assigned_depth": depth,
            "deepest_rank": PR2_RANKS[depth - 1] if depth > 0 else None,
            "deepest_taxon": lineage[depth - 1]["taxon"] if depth > 0 else None,
            "lineage": lineage,
            "warnings": [],
        }
        if novel_cluster is not None:
            item["extras"] = {
                "novelty": {
                    "score": 0.94,
                    "knn_1nn_similarity": 0.52 if seq_id != "ASV_N2" else 0.56,
                    "putative_novel_genus": novel_cluster,
                }
            }
        return item

    async def fake_post(self, url, *, files=None, data=None, headers=None, **kwargs):
        tau_val = float(data["tau"])
        payload = {
            "contract_version": "1.0",
            "run": {
                "run_id": data["run_id"],
                "created_utc": "2026-12-06T12:00:00Z",
                "model": {"name": "RiNALMo-HierAttn-Ens3", "version": "1.0.0", "code_commit": None},
                "reference": {"name": "PR2", "version": "5.0.0", "subset": "18S V4"},
                "marker": {"gene": "18S rRNA", "region": "V4"},
                "ranks": PR2_RANKS,
                "threshold": {"tau": tau_val, "rule": "consecutive prefix >= tau"},
                "confidence_semantics": "calibrated probability",
            },
            "sequences": [
                _custom_seq("ASV_N1", "NovelGen_B", 0.72, tau_val),
                _custom_seq("ASV_N2", "NovelGen_B", 0.72, tau_val),
                _custom_seq("ASV_N3", "NovelGen_A", 0.72, tau_val),
                _custom_seq("ASV_KNOWN", None, 0.90, tau_val),
            ],
        }
        return httpx.Response(200, json=payload, request=httpx.Request("POST", url))

    with patch("httpx.AsyncClient.post", new=fake_post):
        resp = client.post(
            "/api/runs",
            files={
                "file": ("novel.fasta", io.BytesIO(fasta_bytes), "text/plain"),
                "abundance_file": ("ab.csv", io.BytesIO(abundance_csv), "text/csv"),
            },
            data={"threshold_tau": "0.60"},
        )
    assert resp.status_code == 201
    run_id = resp.json()["run_id"]

    bio = client.get(f"/api/runs/{run_id}/biodiversity").json()
    assert bio["asv_read_totals"]["ASV_N3"] == 100
    assert bio["rarefaction_curves"] is not None
    assert bio["rarefaction_curves"]["min_sample_depth"] == 85

    clusters = bio["novel_clusters"]
    assert [c["cluster_id"] for c in clusters] == ["NovelGen_A", "NovelGen_B"]
    assert clusters[0]["total_reads"] == 100
    assert clusters[0]["asv_count"] == 1
    assert clusters[1]["total_reads"] == 30
    assert clusters[1]["asv_count"] == 2
    assert clusters[1]["asv_ids"] == ["ASV_N1", "ASV_N2"]
    assert clusters[1]["mean_knn_similarity"] == pytest.approx(0.54, abs=1e-5)
    assert clusters[1]["sample_distribution"] == {"S1": 15, "S2": 15}
    assert "Protoperidiniaceae" in clusters[1]["nearest_lineage"]

    # Raise tau to 0.85 -> Dinophyceae (0.82), Peridiniales (0.78), and Protoperidiniaceae (0.72) fall below tau
    reapply = client.post(f"/api/runs/{run_id}/reapply-threshold", json={"threshold_tau": 0.85})
    assert reapply.status_code == 200
    bio_high = client.get(f"/api/runs/{run_id}/biodiversity").json()
    assert bio_high["novel_clusters"][1]["nearest_lineage"] == "Eukaryota > TSAR > Alveolata > Dinoflagellata"
