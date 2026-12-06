#!/usr/bin/env python3
"""
RiNALMo-HierAttn v2:
- Multi-Scale 1D Conv (k=3 + k=9) + 3-Tier Rank-Specific Light Attention
- Tabular Fusion + Cosine Classifiers (temperature capped at 30.0)
- FAMO (Fast Adaptive Multitask Optimization, Liu et al., NeurIPS 2023)
- Auto-checkpointing (.pt) + --eval-only fast inference mode
- 3-Head Hierarchical PR2 Tree Decoding + Cosine-Gated Novelty Confidence
"""
import argparse
import csv
import math
import os
import random
import sys
import time
from collections import defaultdict

import h5py
import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F
from sklearn.preprocessing import StandardScaler
from torch.utils.data import DataLoader, Dataset
from tqdm import tqdm

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import read_fasta

TAB_COLS = [
    "seq_len", "gc_global", "gc_skew", "at_skew",
    "gc_5prime", "gc_mid", "gc_3prime", "dinuc_entropy",
]


def set_seed(seed: int):
    random.seed(seed)
    np.random.seed(seed)
    torch.manual_seed(seed)
    torch.cuda.manual_seed_all(seed)


def load_ref_taxonomy(path):
    """ref.tax.tsv has no header: <id>\t<9-rank semicolon lineage>. Returns 8 ranks (Domain..Genus)."""
    out = {}
    with open(path) as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            sid, lineage = line.split("\t", 1)
            out[sid] = lineage.split(";")[:8]
    return out


def load_tabular(path):
    out = {}
    with open(path) as f:
        r = csv.DictReader(f, delimiter="\t")
        for row in r:
            out[row["id"]] = [float(row[c]) for c in TAB_COLS]
    return out


class FAMO:
    """
    Fast Adaptive Multitask Optimization (Liu et al., NeurIPS 2023).
    Balances tasks so their log-losses decrease at an equal relative rate.
    """

    def __init__(self, n_tasks: int, device: torch.device, gamma: float = 0.01, w_lr: float = 0.025):
        self.min_losses = torch.zeros(n_tasks, device=device)
        self.w = torch.zeros(n_tasks, device=device, requires_grad=True)
        self.w_opt = torch.optim.Adam([self.w], lr=w_lr, weight_decay=gamma)
        self.prev_loss = None

    def get_weighted_loss(self, losses: torch.Tensor) -> torch.Tensor:
        self.prev_loss = losses.detach()
        z = F.softmax(self.w, dim=-1)
        D = losses - self.min_losses + 1e-8
        c = (z / D.detach()).sum().detach()
        return (torch.log(D) * z / c).sum()

    def update(self, curr_loss: torch.Tensor):
        if self.prev_loss is None:
            return
        delta = (
            torch.log(self.prev_loss - self.min_losses + 1e-8)
            - torch.log(curr_loss.detach() - self.min_losses + 1e-8)
        )
        with torch.enable_grad():
            d = torch.autograd.grad(F.softmax(self.w, dim=-1), self.w, grad_outputs=delta)[0]
        self.w_opt.zero_grad()
        self.w.grad = d
        self.w_opt.step()

    def weights(self):
        return F.softmax(self.w.detach(), dim=-1).cpu().tolist()


class H5SequenceDataset(Dataset):
    """Streams raw (L, 1280) FP16 token matrices directly from HDF5."""

    def __init__(self, h5_path, ids, tab_matrix, labels=None):
        self.h5_path = h5_path
        self.ids = ids
        self.tab_matrix = tab_matrix.astype(np.float32)
        self.labels = labels
        self.hf = None

    def __len__(self):
        return len(self.ids)

    def __getitem__(self, idx):
        if self.hf is None:
            self.hf = h5py.File(self.h5_path, "r")
        sid = self.ids[idx]
        seq_emb = self.hf[sid][:]  # (L, 1280) fp16
        tab = self.tab_matrix[idx]
        if self.labels is None:
            return sid, seq_emb, tab
        return (
            seq_emb,
            tab,
            self.labels[0][idx],
            self.labels[1][idx],
            self.labels[2][idx],
        )


def collate_train(batch):
    seqs, tabs, y_o, y_f, y_g = zip(*batch)
    max_len = max(s.shape[0] for s in seqs)
    dim = seqs[0].shape[1]
    bsz = len(seqs)

    x_pad = torch.zeros((bsz, max_len, dim), dtype=torch.float16)
    mask = torch.zeros((bsz, max_len), dtype=torch.bool)
    for i, s in enumerate(seqs):
        L = s.shape[0]
        x_pad[i, :L] = torch.from_numpy(s)
        mask[i, :L] = True

    tab_t = torch.from_numpy(np.stack(tabs, axis=0))
    return (
        x_pad,
        mask,
        tab_t,
        torch.tensor(y_o, dtype=torch.long),
        torch.tensor(y_f, dtype=torch.long),
        torch.tensor(y_g, dtype=torch.long),
    )


def collate_infer(batch):
    sids, seqs, tabs = zip(*batch)
    max_len = max(s.shape[0] for s in seqs)
    dim = seqs[0].shape[1]
    bsz = len(seqs)

    x_pad = torch.zeros((bsz, max_len, dim), dtype=torch.float16)
    mask = torch.zeros((bsz, max_len), dtype=torch.bool)
    for i, s in enumerate(seqs):
        L = s.shape[0]
        x_pad[i, :L] = torch.from_numpy(s)
        mask[i, :L] = True

    tab_t = torch.from_numpy(np.stack(tabs, axis=0))
    return list(sids), x_pad, mask, tab_t


class MaskedLightAttention(nn.Module):
    def __init__(self, channels: int, kernel_size: int):
        super().__init__()
        self.attn_conv = nn.Conv1d(
            channels, channels, kernel_size=kernel_size, padding=kernel_size // 2
        )

    def forward(self, x_cl: torch.Tensor, mask: torch.Tensor) -> torch.Tensor:
        attn_logits = self.attn_conv(x_cl)
        attn_logits = attn_logits.masked_fill(~mask.unsqueeze(1), -1e4)
        attn_weights = F.softmax(attn_logits, dim=-1)
        return (x_cl * attn_weights).sum(dim=-1)


class CosineClassifier(nn.Module):
    """L2-normalized cosine classifier with capped learnable temperature."""

    def __init__(self, in_dim: int, num_classes: int, init_scale: float = 16.0, max_scale: float = 30.0):
        super().__init__()
        self.weight = nn.Parameter(torch.empty(num_classes, in_dim))
        nn.init.kaiming_uniform_(self.weight, a=math.sqrt(5))
        self.log_scale = nn.Parameter(torch.tensor(math.log(init_scale)))
        self.max_scale = max_scale

    def forward(self, x: torch.Tensor, return_cosine: bool = False):
        x_norm = F.normalize(x, p=2, dim=-1)
        w_norm = F.normalize(self.weight, p=2, dim=-1)
        cos_sim = F.linear(x_norm, w_norm)
        scale = self.log_scale.exp().clamp(1.0, self.max_scale)
        logits = scale * cos_sim
        if return_cosine:
            return logits, cos_sim
        return logits


class RiNALMoHierAttn(nn.Module):
    def __init__(self, in_dim: int, tab_dim: int, n_order: int, n_family: int, n_genus: int):
        super().__init__()
        self.conv_k3 = nn.Conv1d(in_dim, 256, kernel_size=3, padding=1)
        self.conv_k9 = nn.Conv1d(in_dim, 256, kernel_size=9, padding=4)
        self.front_norm = nn.LayerNorm(512)
        self.front_drop = nn.Dropout(0.25)

        self.attn_order = MaskedLightAttention(512, kernel_size=9)
        self.attn_family = MaskedLightAttention(512, kernel_size=9)
        self.attn_genus = MaskedLightAttention(512, kernel_size=5)

        self.tab_mlp = nn.Sequential(
            nn.Linear(tab_dim, 64),
            nn.LayerNorm(64),
            nn.GELU(),
            nn.Dropout(0.1),
        )

        self.proj_order = nn.Sequential(
            nn.Linear(512 + 64, 512), nn.LayerNorm(512), nn.GELU(), nn.Dropout(0.2)
        )
        self.proj_family = nn.Sequential(
            nn.Linear(512 + 64, 512), nn.LayerNorm(512), nn.GELU(), nn.Dropout(0.2)
        )
        self.proj_genus = nn.Sequential(
            nn.Linear(1024 + 64, 512), nn.LayerNorm(512), nn.GELU(), nn.Dropout(0.2)
        )

        self.head_order = CosineClassifier(512, n_order, init_scale=16.0, max_scale=30.0)
        self.head_family = CosineClassifier(512, n_family, init_scale=16.0, max_scale=30.0)
        self.head_genus = CosineClassifier(512, n_genus, init_scale=16.0, max_scale=30.0)

    def forward(self, x_bld: torch.Tensor, mask: torch.Tensor, tab: torch.Tensor, return_cosine: bool = False):
        x_cl = x_bld.transpose(1, 2)
        h = torch.cat([self.conv_k3(x_cl), self.conv_k9(x_cl)], dim=1)
        h = h.transpose(1, 2)
        h = self.front_drop(F.gelu(self.front_norm(h)))
        h = h * mask.unsqueeze(-1).to(h.dtype)
        h_cl = h.transpose(1, 2)

        p_order = self.attn_order(h_cl, mask)
        p_family = self.attn_family(h_cl, mask)
        p_genus_attn = self.attn_genus(h_cl, mask)
        p_genus_max = h_cl.masked_fill(~mask.unsqueeze(1), -1e4).max(dim=-1).values
        p_genus = torch.cat([p_genus_attn, p_genus_max], dim=-1)

        t_emb = self.tab_mlp(tab)

        z_order = self.proj_order(torch.cat([p_order, t_emb], dim=-1))
        z_family = self.proj_family(torch.cat([p_family, t_emb], dim=-1))
        z_genus = self.proj_genus(torch.cat([p_genus, t_emb], dim=-1))

        if return_cosine:
            lo = self.head_order(z_order)
            lf = self.head_family(z_family)
            lg, cos_g = self.head_genus(z_genus, return_cosine=True)
            return lo, lf, lg, cos_g

        return self.head_order(z_order), self.head_family(z_family), self.head_genus(z_genus)


def build_3head_tree(ref_tax_dict, orders, families, genera):
    """
    Builds PR2 tree structures so:
      - Ranks 0..5 (Domain..Order) are decoded from head_order
      - Rank 6 (Family) is decoded from head_family within the chosen Order
      - Rank 7 (Genus) is decoded from head_genus within the chosen Family
    """
    o2i = {k: i for i, k in enumerate(orders)}
    f2i = {k: i for i, k in enumerate(families)}
    g2i = {k: i for i, k in enumerate(genera)}

    prefix_to_orders = [defaultdict(set) for _ in range(6)]
    order_children = [defaultdict(set) for _ in range(5)]
    order_to_fams = defaultdict(set)
    fam_to_genera = defaultdict(set)

    for ranks in ref_tax_dict.values():
        lin = tuple(ranks)
        o_idx = o2i[lin[5]]
        f_idx = f2i[lin[6]]
        g_idx = g2i[lin[7]]
        for r in range(6):
            pref = lin[: r + 1]
            prefix_to_orders[r][pref].add(o_idx)
            if r < 5:
                order_children[r][pref].add(lin[: r + 2])
        order_to_fams[lin[:6]].add((lin[:7], f_idx))
        fam_to_genera[lin[:7]].add((lin[:8], g_idx))

    prefix_to_orders = [
        {k: sorted(v) for k, v in d.items()} for d in prefix_to_orders
    ]
    order_to_fams = {k: sorted(v) for k, v in order_to_fams.items()}
    fam_to_genera = {k: sorted(v) for k, v in fam_to_genera.items()}
    return prefix_to_orders, order_children, order_to_fams, fam_to_genera


def decode_batch_3head(
    po_np, pf_np, pg_np, cos_g_np,
    prefix_to_orders, order_children, order_to_fams, fam_to_genera,
    cos_power: float = 1.0,
):
    """
    Full 3-head hierarchical decoding with 100% PR2 consistency,
    monotonic confidences, and cosine-gated genus novelty confidence.
    """
    B = po_np.shape[0]
    root_domains = list(prefix_to_orders[0].keys())
    results = []

    for i in range(B):
        po = po_np[i]
        pf = pf_np[i]
        pg = pg_np[i]
        cg = cos_g_np[i]

        # 1. Domain -> Order (ranks 0..5) via head_order
        best_pref = None
        best_conf = -1.0
        for dom in root_domains:
            c = float(po[prefix_to_orders[0][dom]].sum())
            if c > best_conf:
                best_conf = c
                best_pref = dom

        confs = [best_conf]
        cur_pref = best_pref
        for r in range(5):
            best_child = None
            best_c = -1.0
            for child in order_children[r][cur_pref]:
                c = float(po[prefix_to_orders[r + 1][child]].sum())
                if c > best_c:
                    best_c = c
                    best_child = child
            cur_pref = best_child
            confs.append(min(confs[-1], best_c))

        # 2. Family (rank 6) via head_family restricted to chosen Order
        best_fam_pref = None
        best_fam_c = -1.0
        for fam_pref, f_idx in order_to_fams[cur_pref]:
            c = float(pf[f_idx])
            if c > best_fam_c:
                best_fam_c = c
                best_fam_pref = fam_pref
        confs.append(min(confs[-1], best_fam_c))

        # 3. Genus (rank 7) via head_genus restricted to chosen Family + cosine gate
        best_gen_pref = None
        best_gen_c = -1.0
        for gen_pref, g_idx in fam_to_genera[best_fam_pref]:
            raw_cos = max(0.0, float(cg[g_idx]))
            gate = (raw_cos ** cos_power) if cos_power > 0 else 1.0
            c = float(pg[g_idx]) * gate
            if c > best_gen_c:
                best_gen_c = c
                best_gen_pref = gen_pref
        confs.append(min(confs[-1], best_gen_c))

        results.append((";".join(best_gen_pref), ";".join(f"{c:.3f}" for c in confs)))
    return results


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--h5", required=True)
    ap.add_argument("--tab", required=True)
    ap.add_argument("--split-dir", required=True)
    ap.add_argument("--out-pred", required=True)
    ap.add_argument("--ckpt", required=True, help="Path to save/load best checkpoint (.pt)")
    ap.add_argument("--eval-only", action="store_true", help="Skip training and run inference from --ckpt")
    ap.add_argument("--cos-power", type=float, default=1.0, help="Cosine gate exponent for genus conf (0=off)")
    ap.add_argument("--epochs", type=int, default=35)
    ap.add_argument("--batch-size", type=int, default=32)
    ap.add_argument("--grad-accum", type=int, default=2)
    ap.add_argument("--lr", type=float, default=1e-3)
    ap.add_argument("--weight-decay", type=float, default=1e-2)
    ap.add_argument("--label-smoothing", type=float, default=0.05)
    ap.add_argument("--val-frac", type=float, default=0.05)
    ap.add_argument("--num-workers", type=int, default=2)
    ap.add_argument("--seed", type=int, default=42)
    args = ap.parse_args()

    set_seed(args.seed)
    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    print(f"[INFO] Device: {device} | Effective batch size: {args.batch_size * args.grad_accum}")

    ref_ids, _ = read_fasta(os.path.join(args.split_dir, "ref.fasta"))
    qry_ids, _ = read_fasta(os.path.join(args.split_dir, "query.fasta"))
    ref_tax = load_ref_taxonomy(os.path.join(args.split_dir, "ref.tax.tsv"))
    tab_dict = load_tabular(args.tab)

    if args.eval_only:
        print(f"[INFO] Loading checkpoint for eval-only: {args.ckpt}")
        ckpt = torch.load(args.ckpt, map_location="cpu", weights_only=False)
        orders = ckpt["orders"]
        families = ckpt["families"]
        genera = ckpt["genera"]
        scaler = StandardScaler()
        scaler.mean_ = ckpt["scaler_mean"]
        scaler.scale_ = ckpt["scaler_scale"]
        T_qry_s = scaler.transform(np.array([tab_dict[i] for i in qry_ids], dtype=np.float32))

        model = RiNALMoHierAttn(
            in_dim=1280, tab_dim=len(TAB_COLS),
            n_order=len(orders), n_family=len(families), n_genus=len(genera),
        ).to(device)
        model.load_state_dict(ckpt["model_state"])
    else:
        orders = sorted({ref_tax[i][5] for i in ref_ids})
        families = sorted({ref_tax[i][6] for i in ref_ids})
        genera = sorted({ref_tax[i][7] for i in ref_ids})
        o2i = {k: i for i, k in enumerate(orders)}
        f2i = {k: i for i, k in enumerate(families)}
        g2i = {k: i for i, k in enumerate(genera)}

        print(
            f"[INFO] Ref: {len(ref_ids)} seqs | Orders: {len(orders)} | "
            f"Families: {len(families)} | Genera: {len(genera)} | Query: {len(qry_ids)}"
        )

        T_ref = np.array([tab_dict[i] for i in ref_ids], dtype=np.float32)
        T_qry = np.array([tab_dict[i] for i in qry_ids], dtype=np.float32)
        scaler = StandardScaler().fit(T_ref)
        T_ref_s = scaler.transform(T_ref)
        T_qry_s = scaler.transform(T_qry)

        genus_to_indices = defaultdict(list)
        for idx, sid in enumerate(ref_ids):
            genus_to_indices[ref_tax[sid][7]].append(idx)

        val_idx, train_idx = [], []
        rng = random.Random(args.seed)
        for g, idxs in genus_to_indices.items():
            if args.val_frac > 0 and len(idxs) >= 2:
                rng.shuffle(idxs)
                n_val = min(len(idxs) - 1, max(1, int(round(len(idxs) * args.val_frac))))
                val_idx.extend(idxs[:n_val])
                train_idx.extend(idxs[n_val:])
            else:
                train_idx.extend(idxs)

        print(f"[INFO] Train seqs: {len(train_idx)} | Internal Val seqs: {len(val_idx)}")

        def make_labels(indices):
            return (
                [o2i[ref_tax[ref_ids[i]][5]] for i in indices],
                [f2i[ref_tax[ref_ids[i]][6]] for i in indices],
                [g2i[ref_tax[ref_ids[i]][7]] for i in indices],
            )

        train_ds = H5SequenceDataset(
            args.h5, [ref_ids[i] for i in train_idx], T_ref_s[train_idx], make_labels(train_idx)
        )
        train_loader = DataLoader(
            train_ds, batch_size=args.batch_size, shuffle=True,
            num_workers=args.num_workers, collate_fn=collate_train,
            pin_memory=True, persistent_workers=(args.num_workers > 0),
        )

        val_loader = None
        if len(val_idx) > 0:
            val_ds = H5SequenceDataset(
                args.h5, [ref_ids[i] for i in val_idx], T_ref_s[val_idx], make_labels(val_idx)
            )
            val_loader = DataLoader(
                val_ds, batch_size=args.batch_size, shuffle=False,
                num_workers=args.num_workers, collate_fn=collate_train,
                pin_memory=True, persistent_workers=(args.num_workers > 0),
            )

        model = RiNALMoHierAttn(
            in_dim=1280, tab_dim=len(TAB_COLS),
            n_order=len(orders), n_family=len(families), n_genus=len(genera),
        ).to(device)
        print(f"[INFO] Trainable parameters: {sum(p.numel() for p in model.parameters() if p.requires_grad) / 1e6:.2f}M")

        optimizer = torch.optim.AdamW(model.parameters(), lr=args.lr, weight_decay=args.weight_decay)
        scheduler = torch.optim.lr_scheduler.CosineAnnealingLR(optimizer, T_max=args.epochs, eta_min=1e-5)
        criterion = nn.CrossEntropyLoss(label_smoothing=args.label_smoothing)
        famo = FAMO(n_tasks=3, device=device)
        grad_scaler = torch.amp.GradScaler("cuda", enabled=(device.type == "cuda"))

        os.makedirs(os.path.dirname(os.path.abspath(args.ckpt)), exist_ok=True)
        best_val_acc = -1.0
        t0 = time.time()

        for epoch in range(1, args.epochs + 1):
            model.train()
            optimizer.zero_grad(set_to_none=True)
            tr_loss = 0.0
            n_batches = 0

            pbar = tqdm(train_loader, desc=f"Epoch {epoch:02d}/{args.epochs}", leave=False)
            for step, (x_pad, mask, tab, y_o, y_f, y_g) in enumerate(pbar, 1):
                x_pad = x_pad.to(device, non_blocking=True)
                mask = mask.to(device, non_blocking=True)
                tab = tab.to(device, non_blocking=True)
                y_o = y_o.to(device, non_blocking=True)
                y_f = y_f.to(device, non_blocking=True)
                y_g = y_g.to(device, non_blocking=True)

                with torch.amp.autocast("cuda", dtype=torch.float16, enabled=(device.type == "cuda")):
                    lo, lf, lg = model(x_pad, mask, tab)
                    losses = torch.stack([criterion(lo, y_o), criterion(lf, y_f), criterion(lg, y_g)])
                    loss = famo.get_weighted_loss(losses)
                    loss_scaled = loss / args.grad_accum

                grad_scaler.scale(loss_scaled).backward()

                if step % args.grad_accum == 0 or step == len(train_loader):
                    grad_scaler.unscale_(optimizer)
                    torch.nn.utils.clip_grad_norm_(model.parameters(), 2.0)
                    grad_scaler.step(optimizer)
                    grad_scaler.update()
                    optimizer.zero_grad(set_to_none=True)

                    # Exact FAMO weight update on current GPU batch (0 extra SSD I/O)
                    with torch.no_grad():
                        with torch.amp.autocast("cuda", dtype=torch.float16, enabled=(device.type == "cuda")):
                            lo2, lf2, lg2 = model(x_pad, mask, tab)
                            curr_losses = torch.stack([
                                criterion(lo2, y_o), criterion(lf2, y_f), criterion(lg2, y_g)
                            ])
                    famo.update(curr_losses)

                tr_loss += losses.sum().item()
                n_batches += 1

            scheduler.step()
            tr_loss /= max(1, n_batches)

            val_str = ""
            if val_loader is not None:
                model.eval()
                c_o = c_f = c_g = total = 0
                with torch.no_grad():
                    for x_pad, mask, tab, y_o, y_f, y_g in val_loader:
                        x_pad = x_pad.to(device, non_blocking=True)
                        mask = mask.to(device, non_blocking=True)
                        tab = tab.to(device, non_blocking=True)
                        y_o = y_o.to(device, non_blocking=True)
                        y_f = y_f.to(device, non_blocking=True)
                        y_g = y_g.to(device, non_blocking=True)
                        with torch.amp.autocast("cuda", dtype=torch.float16, enabled=(device.type == "cuda")):
                            lo, lf, lg = model(x_pad, mask, tab)
                        c_o += (lo.argmax(-1) == y_o).sum().item()
                        c_f += (lf.argmax(-1) == y_f).sum().item()
                        c_g += (lg.argmax(-1) == y_g).sum().item()
                        total += y_g.size(0)
                acc_o, acc_f, acc_g = c_o / total, c_f / total, c_g / total
                val_str = f" | Val O/F/G: {acc_o:.4f}/{acc_f:.4f}/{acc_g:.4f}"
                if acc_g > best_val_acc:
                    best_val_acc = acc_g
                    torch.save({
                        "model_state": {k: v.cpu() for k, v in model.state_dict().items()},
                        "orders": orders,
                        "families": families,
                        "genera": genera,
                        "scaler_mean": scaler.mean_,
                        "scaler_scale": scaler.scale_,
                        "best_val_acc": best_val_acc,
                        "epoch": epoch,
                    }, args.ckpt)

            w_vals = famo.weights()
            elapsed = (time.time() - t0) / 60.0
            print(
                f"Epoch {epoch:02d}/{args.epochs} | SumCE: {tr_loss:.4f}{val_str} | "
                f"FAMO W(O/F/G): {w_vals[0]:.2f}/{w_vals[1]:.2f}/{w_vals[2]:.2f} | {elapsed:.1f}m"
            )

        print(f"[INFO] Loading best checkpoint ({args.ckpt}, Val Genus Acc: {best_val_acc:.4f})")
        ckpt = torch.load(args.ckpt, map_location=device, weights_only=False)
        model.load_state_dict(ckpt["model_state"])

    # 3-Head Hierarchical Inference on query.fasta
    print(f"[INFO] Running 3-head PR2 inference (cos_power={args.cos_power}) on query.fasta...")
    prefix_to_orders, order_children, order_to_fams, fam_to_genera = build_3head_tree(
        ref_tax, orders, families, genera
    )

    qry_ds = H5SequenceDataset(args.h5, qry_ids, T_qry_s, labels=None)
    qry_loader = DataLoader(
        qry_ds, batch_size=args.batch_size, shuffle=False,
        num_workers=args.num_workers, collate_fn=collate_infer, pin_memory=True,
    )

    model.eval()
    os.makedirs(os.path.dirname(os.path.abspath(args.out_pred)), exist_ok=True)
    with open(args.out_pred, "w") as out_f:
        out_f.write("id\tlineage\tconf\n")
        with torch.no_grad():
            for sids, x_pad, mask, tab in tqdm(qry_loader, desc="Predicting"):
                x_pad = x_pad.to(device, non_blocking=True)
                mask = mask.to(device, non_blocking=True)
                tab = tab.to(device, non_blocking=True)
                with torch.amp.autocast("cuda", dtype=torch.float16, enabled=(device.type == "cuda")):
                    lo, lf, lg, cos_g = model(x_pad, mask, tab, return_cosine=True)
                po = F.softmax(lo.float(), dim=-1).cpu().numpy()
                pf = F.softmax(lf.float(), dim=-1).cpu().numpy()
                pg = F.softmax(lg.float(), dim=-1).cpu().numpy()
                cg = cos_g.float().cpu().numpy()
                decoded = decode_batch_3head(
                    po, pf, pg, cg,
                    prefix_to_orders, order_children, order_to_fams, fam_to_genera,
                    cos_power=args.cos_power,
                )
                for sid, (lin_str, conf_str) in zip(sids, decoded):
                    out_f.write(f"{sid}\t{lin_str}\t{conf_str}\n")

    print(f"[DONE] Saved predictions -> {args.out_pred}")


if __name__ == "__main__":
    main()
