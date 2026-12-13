#!/usr/bin/env python3
"""
Local tree-sitter AST code-graph analyzer & safe archive extractor for Paper <-> Code Audit.
Uses `graphify extract --code-only` (zero LLM cost, local tree-sitter parsing)
to map classes, functions, imports, call edges, entry points, unwired symbols, and stubs.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import zipfile
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any

STUB_RE = re.compile(r"\b(NotImplementedError|TODO|FIXME|pass\s*#\s*todo|raise\s+NotImplemented)\b", re.IGNORECASE)
SKIP_DIR_RE = re.compile(
    r"(?:^|/)(?:node_modules|\.git|\.github|dist|build|__pycache__|\.venv|venv|assets|images|imgs|figs|figures|third_party|vendor|checkpoints|weights|correct_patches|__MACOSX)(?:/|$)",
    re.IGNORECASE,
)
ALLOWED_EXT = {
    ".py", ".ts", ".tsx", ".js", ".jsx", ".cpp", ".cc", ".cxx", ".c", ".h", ".hpp",
    ".rs", ".go", ".java", ".jl", ".cu", ".sh", ".yaml", ".yml", ".toml", ".json",
    ".ini", ".cfg", ".md", ".txt",
}
EXT_LANG = {
    ".py": "Python",
    ".ts": "TypeScript",
    ".tsx": "TypeScript",
    ".js": "JavaScript",
    ".jsx": "JavaScript",
    ".cpp": "C++",
    ".cc": "C++",
    ".cxx": "C++",
    ".c": "C",
    ".h": "C/C++",
    ".hpp": "C++",
    ".rs": "Rust",
    ".go": "Go",
    ".java": "Java",
    ".jl": "Julia",
    ".sh": "Shell",
    ".cu": "CUDA",
}


def score_archive_member(rel: str, size: int) -> int:
    if not rel or rel.endswith("/") or rel.startswith("/") or ".." in Path(rel).parts:
        return -1
    if SKIP_DIR_RE.search(rel):
        return -1
    suffix = Path(rel).suffix.lower()
    if suffix not in ALLOWED_EXT:
        return -1
    if size <= 0 or size > 120_000:
        return -1
    base = Path(rel).name.lower()
    if base in {"package-lock.json", "yarn.lock", "pnpm-lock.yaml", "uv.lock"}:
        return -1
    low = rel.lower()
    score = 10
    if base.startswith("readme"):
        score += 90
    if suffix in {".yaml", ".yml", ".toml", ".ini", ".cfg"} or "config" in low:
        score += 45
    if any(k in low for k in ("train", "eval", "model", "loss", "agent", "tool", "rag", "search", "patch", "val", "main", "run", "infer", "benchmark")):
        score += 42
    if suffix in {".py", ".ts", ".cpp", ".rs", ".cu", ".java"}:
        score += 25
    if len(Path(rel).parts) <= 3:
        score += 10
    return score


def extract_zip_safely(zip_path: Path, repo_dir: Path, max_files: int = 45) -> dict[str, Any]:
    if not zip_path.exists():
        return {"ok": False, "error": "Archive file not found."}
    repo_dir.mkdir(parents=True, exist_ok=True)
    repo_resolved = repo_dir.resolve()

    try:
        with zipfile.ZipFile(zip_path, "r") as zf:
            infos = [i for i in zf.infolist() if not i.is_dir()]
            total_files = len(infos)

            # Strip single common top-level directory if present
            top_parts = {Path(i.filename).parts[0] for i in infos if Path(i.filename).parts}
            strip_prefix = next(iter(top_parts)) + "/" if len(top_parts) == 1 and all(i.filename.startswith(next(iter(top_parts)) + "/") for i in infos) else ""

            candidates = []
            for info in infos:
                rel = info.filename[len(strip_prefix):] if strip_prefix else info.filename
                sc = score_archive_member(rel, info.file_size)
                if sc > 0:
                    candidates.append((sc, rel, info))
            candidates.sort(key=lambda item: (-item[0], item[1]))

            extracted: list[str] = []
            for _sc, rel, info in candidates[:max_files]:
                dest = (repo_resolved / rel).resolve()
                if not str(dest).startswith(str(repo_resolved) + os.sep):
                    continue
                raw = zf.read(info)
                if len(raw) > 120_000 or b"\x00" in raw:
                    continue
                dest.parent.mkdir(parents=True, exist_ok=True)
                dest.write_bytes(raw)
                extracted.append(rel)

            return {
                "ok": True,
                "totalRepoFiles": total_files,
                "filesInspected": len(extracted),
                "downloadedFiles": sorted(extracted),
            }
    except zipfile.BadZipFile:
        return {"ok": False, "error": "Uploaded or downloaded file is not a valid ZIP archive."}
    except Exception as exc:
        return {"ok": False, "error": f"Failed to extract archive: {exc}"}


def scan_repo_files(repo_dir: Path) -> dict[str, Any]:
    languages: Counter[str] = Counter()
    stubs: list[dict[str, Any]] = []
    config_files: list[str] = []
    entry_points: list[str] = []
    all_files: list[str] = []

    for path in sorted(repo_dir.rglob("*")):
        if not path.is_file():
            continue
        rel = path.relative_to(repo_dir).as_posix()
        all_files.append(rel)
        suffix = path.suffix.lower()
        if suffix in EXT_LANG:
            languages[EXT_LANG[suffix]] += 1
        low = rel.lower()
        if suffix in {".yaml", ".yml", ".toml", ".json", ".ini", ".cfg"} or "config" in low:
            if not low.endswith(("package-lock.json", "tsconfig.json")):
                config_files.append(rel)
        base = path.name.lower()
        if any(tok in base for tok in ("train", "eval", "test", "main", "run", "infer", "generate", "predict", "demo", "gen_patch", "validate", "server")):
            if suffix in {".py", ".sh", ".ts", ".js"}:
                entry_points.append(rel)

        if suffix in EXT_LANG and len(stubs) < 25:
            try:
                text = path.read_text(encoding="utf-8", errors="ignore")
                for lineno, line in enumerate(text.splitlines(), start=1):
                    if STUB_RE.search(line):
                        stubs.append({
                            "file": rel,
                            "line": lineno,
                            "text": line.strip()[:220],
                        })
                        if len(stubs) >= 25:
                            break
            except Exception:
                pass

    return {
        "files": all_files,
        "languages": [lang for lang, _ in languages.most_common(10)],
        "stubs": stubs[:20],
        "configFiles": config_files[:20],
        "entryPoints": entry_points[:20],
    }


def analyze_repo(workspace: Path) -> dict[str, Any]:
    repo_dir = workspace / "repo"
    if not repo_dir.exists():
        return {"ok": False, "error": "Repository directory missing."}

    scan = scan_repo_files(repo_dir)
    graphify_bin = Path(sys.executable).parent / "graphify"
    graph_json = workspace / "graphify-out" / "graph.json"

    cmd = [
        str(graphify_bin),
        "extract",
        str(repo_dir),
        "--code-only",
        "--no-gitignore",
        "--no-cluster",
        "--out",
        str(workspace),
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=60, env=os.environ.copy())

    symbols: list[dict[str, Any]] = []
    callers: dict[str, list[str]] = defaultdict(list)
    callees: dict[str, list[str]] = defaultdict(list)
    edge_count = 0

    if proc.returncode == 0 and graph_json.exists():
        try:
            data = json.loads(graph_json.read_text(encoding="utf-8"))
            raw_nodes = data.get("nodes") or []
            raw_edges = data.get("links") or data.get("edges") or []
            edge_count = len(raw_edges)
            node_label: dict[str, str] = {}

            for n in raw_nodes:
                nid = str(n.get("id") or "")
                label = str(n.get("label") or nid)
                node_label[nid] = label

            for e in raw_edges:
                src = str(e.get("source") or "")
                tgt = str(e.get("target") or "")
                rel = str(e.get("relation") or "")
                if rel in {"calls", "uses", "references", "imports", "inherits"}:
                    if tgt and src:
                        callers[tgt].append(node_label.get(src, src))
                        callees[src].append(node_label.get(tgt, tgt))

            for n in raw_nodes:
                nid = str(n.get("id") or "")
                label = str(n.get("label") or nid)
                src_file = str(n.get("source_file") or "")
                if src_file.startswith("repo/"):
                    src_file = src_file[5:]
                loc = str(n.get("source_location") or "")
                line_num = None
                m = re.search(r"L(\d+)", loc)
                if m:
                    line_num = int(m.group(1))
                elif isinstance(n.get("line"), int):
                    line_num = n["line"]
                symbols.append({
                    "id": nid,
                    "label": label[:120],
                    "file": src_file[:240],
                    "line": line_num,
                    "callerCount": len(callers.get(nid, [])),
                    "calleeCount": len(callees.get(nid, [])),
                    "sampleCallers": callers.get(nid, [])[:5],
                    "sampleCallees": callees.get(nid, [])[:5],
                })
        except Exception:
            pass

    symbols.sort(key=lambda s: (-s["callerCount"] - s["calleeCount"], s["file"], s["label"]))
    unwired = [
        s for s in symbols
        if s["callerCount"] == 0 and s["file"] and not any(ep == s["file"] for ep in scan["entryPoints"]) and not s["label"].startswith("__")
    ][:25]

    return {
        "ok": True,
        "filesCount": len(scan["files"]),
        "symbolsCount": len(symbols),
        "edgesCount": edge_count,
        "languages": scan["languages"],
        "stubs": scan["stubs"],
        "configFiles": scan["configFiles"],
        "entryPoints": scan["entryPoints"],
        "unwiredSymbols": unwired,
        "symbols": symbols[:250],
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Analyze paper repository with Graphify AST")
    parser.add_argument("--workspace", required=True)
    parser.add_argument("--extract-zip", default=None)
    args = parser.parse_args()
    ws = Path(args.workspace).resolve()
    if args.extract_zip:
        res = extract_zip_safely(Path(args.extract_zip).resolve(), ws / "repo")
        print(json.dumps(res))
        return 0 if res.get("ok") else 1
    result = analyze_repo(ws)
    print(json.dumps(result))
    return 0 if result.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main())
