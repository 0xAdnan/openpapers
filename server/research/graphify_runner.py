#!/usr/bin/env python3
"""
Local Graphify bridge for Open Papers Topic GraphRAG.

Uses the installed `graphify` package (Leiden clustering via graspologic,
`graphify extract` for LLM semantic extraction, `graphify.analyze` for god nodes,
surprising connections, and suggested questions, and `graphify.export.to_json`
for canonical graph.json output), while fusing deterministic academic citation,
benchmark, and paper provenance metadata from Open Papers.
"""

from __future__ import annotations

import argparse
import importlib.metadata
import json
import os
import re
import subprocess
import sys
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import networkx as nx
from networkx.readwrite import json_graph
from rapidfuzz import fuzz

import graphify.analyze as ga
import graphify.cluster as gc
import graphify.export as ge
import graphify.report as gr

STOPWORDS = {
    "a", "an", "and", "are", "as", "at", "be", "been", "between", "both", "but",
    "by", "can", "compared", "could", "data", "different", "do", "does", "during",
    "each", "either", "even", "few", "for", "from", "further", "had", "has", "have",
    "having", "here", "how", "however", "if", "in", "including", "into", "is", "it",
    "its", "large", "many", "may", "method", "methods", "model", "models", "more",
    "most", "much", "new", "no", "not", "of", "on", "one", "only", "or", "other",
    "our", "out", "over", "paper", "papers", "performance", "propose", "proposed",
    "recent", "related", "research", "results", "same", "several", "show", "shown",
    "shows", "significant", "similar", "since", "so", "some", "state", "study",
    "such", "system", "systems", "task", "tasks", "than", "that", "the", "their",
    "them", "then", "there", "these", "they", "this", "those", "through", "to",
    "two", "under", "up", "use", "used", "using", "various", "very", "via", "was",
    "we", "were", "what", "when", "where", "which", "while", "who", "will", "with",
    "within", "without", "work", "works", "approach", "approaches", "based",
    "evaluation", "experiments", "existing", "framework", "improve", "improved",
    "improves", "introduce", "introduced", "learning", "network", "neural", "novel",
    "problem", "provide", "quality", "real", "representation", "section", "set",
    "simple", "standard", "table", "technique", "techniques", "time", "training",
    "well", "achieve", "achieves", "across", "also", "analysis", "better",
    "benchmark", "benchmarks", "challenges", "complex", "current", "demonstrate",
    "demonstrates", "design", "effective", "efficient", "enable", "enables",
    "evaluate", "evaluated", "evaluate", "example", "existing", "experiments",
    "findings", "first", "general", "given", "high", "key", "known", "language",
    "level", "like", "limited", "main", "make", "making", "multiple", "need",
    "often", "order", "part", "particular", "present", "presents", "previous",
    "prior", "process", "processing", "require", "requires", "scale", "second",
    "single", "small", "specific", "step", "steps", "still", "strong", "three",
    "toward", "towards", "traditional", "type", "understand", "understanding",
    "wide", "widely", "world", "performs", "perform", "performing", "outperform",
    "outperforms", "outperforming", "removes", "remove", "removing", "combines",
    "combine", "combining", "achieving", "accelerate", "accelerates", "accelerating",
    "rethinking", "extra", "separate", "rather", "instead", "need", "needs", "top",
    "adding", "add", "called", "named", "built", "designed", "predict", "predicts",
    "predicting", "generate", "generates", "generating", "allows", "allow", "reduces",
    "reduce", "reducing", "increases", "increase", "increasing", "proposes", "introduces",
    "utilizes", "utilize", "leverages", "leverage", "applies", "apply", "employs",
    "employ", "trains", "trained", "evaluates", "compares", "compare", "replaces",
    "replace", "extends", "extend", "enhances", "enhance", "handles", "handle",
    "supports", "support", "addresses", "address", "mitigates", "mitigate", "solves",
    "solve", "tackles", "tackle", "captures", "capture", "remains", "remain",
    "becomes", "become", "serves", "serve", "consists", "consist", "contains",
    "contain", "includes", "include", "depends", "depend", "relies", "rely",
    "focuses", "focus", "targets", "target", "improves", "significantly",
}

CONFIDENCE_RANK = {"EXTRACTED": 3, "INFERRED": 2, "AMBIGUOUS": 1}


def slugify(text: str) -> str:
    cleaned = re.sub(r"[^a-z0-9]+", "_", text.lower()).strip("_")
    return cleaned[:80] or "node"


def short_paper_label(paper: dict[str, Any]) -> str:
    authors = paper.get("authors") or []
    if authors:
        first = str(authors[0]).strip()
        surname = first.split(",")[0].strip() if "," in first else first.split()[-1]
    else:
        surname = "Paper"
    year = paper.get("year")
    year_str = str(year) if year else "n.d."
    title = str(paper.get("title") or "").strip()
    short_title = title if len(title) <= 44 else title[:41].rstrip() + "..."
    return f"{surname} ({year_str}): {short_title}"


def extract_paper_id_from_source(source_file: str | None, known_ids: set[str]) -> str | None:
    if not source_file:
        return None
    name = Path(source_file).stem
    if name in known_ids:
        return name
    for pid in known_ids:
        if pid in source_file:
            return pid
    return None


def infer_node_kind(raw_node: dict[str, Any], label: str) -> str:
    existing = str(raw_node.get("kind") or "").lower()
    if existing in {"paper", "concept", "method", "benchmark", "finding", "topic", "author", "document"}:
        return existing
    file_type = str(raw_node.get("file_type") or "").lower()
    low = label.lower()
    if file_type == "paper":
        return "paper"
    if any(tok in low for tok in ("benchmark", "dataset", "suite", "mmlu", "gsm8k", "squad", "glue", "humaneval", "bench", "corpus")):
        return "benchmark"
    if any(tok in low for tok in ("algorithm", "decoding", "attention", "transformer", "architecture", "optimizer", "retrieval", "sampling", "head", "layer", "encoder", "decoder", "loss", "training", "pruning", "quantization", "rag")):
        return "method"
    if any(tok in low for tok in ("limitation", "overhead", "speedup", "accuracy", "latency", "hallucination", "tradeoff", "improvement", "gain")):
        return "finding"
    if file_type == "document":
        return "document"
    return "concept"


def extract_key_phrases(papers: list[dict[str, Any]], topic: str) -> dict[str, list[str]]:
    """
    Deterministic technical phrase & acronym extractor used when LLM extraction
    is unavailable or skipped. Keeps only phrases that appear across multiple
    papers or stand out as named methods/acronyms so the graph stays high-signal.
    """
    topic_tokens = set(re.findall(r"[a-z0-9]+", topic.lower()))
    phrase_papers: dict[str, set[str]] = defaultdict(set)
    display_form: dict[str, Counter[str]] = defaultdict(Counter)

    acronym_re = re.compile(r"\b[A-Z][A-Z0-9]{1,12}(?:-[A-Z0-9]{1,8})?\b")
    camel_re = re.compile(r"\b[A-Z][a-z]+[A-Z][A-Za-z0-9]{1,18}\b")
    word_re = re.compile(r"[A-Za-z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)?")
    noise_phrases = {
        "code available", "source code", "open source", "pass fail", "github",
        "supplementary material", "experimental results", "future work",
        "related work", "case study", "ablation study", "ablation studies",
        "state art", "real world", "end end", "zero shot", "few shot",
        "large scale", "high quality", "low cost", "wide range",
    }

    for paper in papers:
        pid = paper["id"]
        title = str(paper.get("title") or "")
        abstract = str(paper.get("abstract") or "")
        text = f"{title}. {abstract}"

        # 1) Acronyms & CamelCase method names (e.g., LoRA, GraphRAG, SpecBench, EAGLE)
        for match in list(acronym_re.findall(text)) + list(camel_re.findall(text)):
            cleaned_m = match.strip("-")
            if len(cleaned_m) < 3 or cleaned_m.endswith("-"):
                continue
            norm = cleaned_m.lower()
            if norm in STOPWORDS or norm in {"http", "https", "doi", "arxiv", "pdf", "url", "fig", "sec", "llm", "llms", "nlp", "pass", "fail"}:
                continue
            phrase_papers[norm].add(pid)
            display_form[norm][cleaned_m] += 2 if cleaned_m in title else 1

        # 2) Clean 2-word and 3-word technical noun phrases
        sentences = re.split(r"[.;:!?()\n]+", text)
        for sentence in sentences:
            words = [w.strip("-") for w in word_re.findall(sentence) if len(w.strip("-")) >= 2]
            lowered = [w.lower() for w in words]
            for n in (2, 3):
                for i in range(len(words) - n + 1):
                    chunk = lowered[i : i + n]
                    if chunk[0] in STOPWORDS or chunk[-1] in STOPWORDS:
                        continue
                    if all(tok in STOPWORDS or tok in topic_tokens for tok in chunk):
                        continue
                    if any(len(tok) < 3 for tok in chunk):
                        continue
                    phrase = " ".join(chunk)
                    if phrase in noise_phrases:
                        continue
                    phrase_papers[phrase].add(pid)
                    pretty = " ".join(words[i : i + n])
                    display_form[phrase][pretty] += 2 if sentence in title else 1

    # Rank phrases: prioritize cross-paper concepts (df >= 2) and crisp single-token named methods/acronyms
    scored: list[tuple[float, str, set[str]]] = []
    for norm, pids in phrase_papers.items():
        df = len(pids)
        is_single_named = (" " not in norm) and any(
            any(c.isupper() for c in form[1:]) or form.isupper()
            for form in display_form[norm]
        )
        if df < 2 and not is_single_named:
            continue
        if df > max(3, int(len(papers) * 0.85)):
            continue
        score = df * 3.2 + (2.0 if is_single_named else 0.0) + (0.8 if " " in norm else 0.0)
        scored.append((score, norm, pids))

    scored.sort(key=lambda item: (-item[0], item[1]))
    chosen_norms: list[str] = []
    for _score, norm, _pids in scored:
        # Avoid redundant substrings of already selected phrases
        if any(norm in existing or existing in norm for existing in chosen_norms):
            continue
        chosen_norms.append(norm)
        if len(chosen_norms) >= 24:
            break

    result: dict[str, list[str]] = {}
    for norm in chosen_norms:
        best_label = display_form[norm].most_common(1)[0][0]
        if best_label.islower():
            best_label = best_label.title()
        result[best_label] = sorted(phrase_papers[norm])
    return result


def summarize_graphify_error(stderr: str, stdout: str) -> str:
    combined = f"{stderr}\n{stdout}"
    if "402" in combined or "Insufficient Balance" in combined or "quota" in combined.lower():
        return "Your API key has insufficient balance or quota. Add another key under API key for deeper concept extraction; showing the citation and metadata map."
    if "401" in combined or "Invalid API key" in combined or "Authentication" in combined:
        return "API key authentication failed. Check your key under API key; showing the citation and metadata map."
    if "429" in combined or "rate limit" in combined.lower():
        return "API rate limit reached. Showing the citation and metadata map for now."
    if "timed out" in combined.lower() or "timeout" in combined.lower():
        return "Deep concept extraction timed out. Showing the citation and metadata map."
    return "Deep concept extraction was unavailable for this request. Showing the citation and metadata map."


def run_graphify_extract(
    workspace: Path,
    papers_dir: Path,
    backend: str,
    model: str | None,
    timeout_seconds: int,
) -> tuple[Path | None, str | None]:
    graphify_bin = Path(sys.executable).parent / "graphify"
    cmd = [
        str(graphify_bin),
        "extract",
        str(papers_dir),
        "--backend",
        backend,
        "--no-gitignore",
        "--no-cluster",
        "--max-concurrency",
        "3",
        "--api-timeout",
        str(min(timeout_seconds, 120)),
        "--out",
        str(workspace),
    ]
    if model:
        cmd.extend(["--model", model])

    try:
        proc = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            timeout=timeout_seconds,
            env=os.environ.copy(),
        )
    except subprocess.TimeoutExpired:
        return None, "Semantic extraction timed out. Showing structural Graphify graph."
    except Exception as exc:
        return None, f"Failed to run graphify extract ({exc}). Showing structural Graphify graph."

    candidate = workspace / "graphify-out" / "graph.json"
    if proc.returncode == 0 and candidate.exists():
        try:
            data = json.loads(candidate.read_text(encoding="utf-8"))
            if data.get("nodes"):
                return candidate, None
        except Exception:
            pass
    return None, summarize_graphify_error(proc.stderr, proc.stdout)


def merge_edge(
    G: nx.Graph,
    source: str,
    target: str,
    *,
    relation: str,
    confidence: str,
    confidence_score: float,
    layer: str,
    source_file: str = "",
    paper_id: str | None = None,
) -> None:
    if source == target or source not in G or target not in G:
        return
    if G.has_edge(source, target):
        existing = G[source][target]
        # Prefer deterministic citation edges or higher-confidence edges
        if existing.get("layer") == "citation" and layer != "citation":
            return
        if CONFIDENCE_RANK.get(existing.get("confidence", "INFERRED"), 0) > CONFIDENCE_RANK.get(confidence, 0):
            return
    G.add_edge(
        source,
        target,
        relation=relation,
        confidence=confidence,
        confidence_score=round(float(confidence_score), 3),
        layer=layer,
        source_file=source_file,
        paper_id=paper_id or "",
        weight=1.0 if confidence == "EXTRACTED" else max(0.35, float(confidence_score)),
    )


def build_command(args: argparse.Namespace) -> int:
    workspace = Path(args.workspace).resolve()
    manifest_path = workspace / "manifest.json"
    papers_dir = workspace / "papers"
    if not manifest_path.exists():
        print(json.dumps({"ok": False, "error": f"Missing manifest.json in {workspace}"}))
        return 1

    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    topic: str = manifest["topic"]
    papers: list[dict[str, Any]] = manifest.get("papers") or []
    known_ids = {p["id"] for p in papers}
    paper_by_id = {p["id"]: p for p in papers}

    extraction_mode = "graphify-structural"
    warning: str | None = None
    semantic_graph_data: dict[str, Any] | None = None

    if args.mode != "structural" and args.backend and args.backend != "none":
        extracted_path, err = run_graphify_extract(
            workspace=workspace,
            papers_dir=papers_dir,
            backend=args.backend,
            model=args.model,
            timeout_seconds=args.timeout,
        )
        if extracted_path and extracted_path.exists():
            semantic_graph_data = json.loads(extracted_path.read_text(encoding="utf-8"))
            if semantic_graph_data.get("nodes"):
                extraction_mode = "graphify-llm"
        elif err:
            warning = err
            if args.mode == "llm":
                print(json.dumps({"ok": False, "error": err}))
                return 2
    elif args.mode == "auto" and (not args.backend or args.backend == "none"):
        warning = "Add an API key to enable deeper concept extraction and question synthesis. Showing the citation and metadata map."

    G = nx.Graph()

    # 1. Always add deterministic Paper nodes from Open Papers manifest
    for paper in papers:
        pid = paper["id"]
        nid = f"paper:{pid}"
        G.add_node(
            nid,
            label=short_paper_label(paper),
            kind="paper",
            file_type="paper",
            source_file=f"papers/{pid}.md",
            paper_id=pid,
            paper_ids=[pid],
            citations=int(paper.get("citations") or 0),
            year=paper.get("year"),
            summary=(paper.get("abstract") or "")[:360],
        )

    # 2. Merge Graphify LLM semantic nodes & edges when available
    semantic_node_count = 0
    if semantic_graph_data:
        id_map: dict[str, str] = {}
        label_to_id: dict[str, str] = {}

        for raw in semantic_graph_data.get("nodes") or []:
            raw_id = str(raw.get("id") or "").strip()
            label = str(raw.get("label") or raw_id).strip()
            if not raw_id or not label:
                continue
            source_file = str(raw.get("source_file") or "")
            linked_pid = extract_paper_id_from_source(source_file, known_ids)

            # Skip duplicate file-wrapper nodes that just repeat a paper title
            matched_paper = None
            if linked_pid:
                p_title = paper_by_id[linked_pid]["title"]
                if fuzz.ratio(label.lower(), p_title.lower()) >= 86 or label.lower() == f"{linked_pid}.md".lower():
                    matched_paper = f"paper:{linked_pid}"

            if matched_paper:
                id_map[raw_id] = matched_paper
                continue

            norm_label = re.sub(r"\s+", " ", label.lower()).strip()
            if norm_label in label_to_id:
                canonical_id = label_to_id[norm_label]
                id_map[raw_id] = canonical_id
                if linked_pid and linked_pid not in G.nodes[canonical_id]["paper_ids"]:
                    G.nodes[canonical_id]["paper_ids"].append(linked_pid)
                continue

            kind = infer_node_kind(raw, label)
            canonical_id = f"{kind}:{slugify(label)}"
            suffix = 2
            while canonical_id in G and G.nodes[canonical_id].get("label", "").lower() != norm_label:
                canonical_id = f"{kind}:{slugify(label)}_{suffix}"
                suffix += 1

            label_to_id[norm_label] = canonical_id
            id_map[raw_id] = canonical_id
            if canonical_id not in G:
                G.add_node(
                    canonical_id,
                    label=label[:120],
                    kind=kind,
                    file_type=str(raw.get("file_type") or "concept"),
                    source_file=source_file,
                    paper_id=linked_pid or "",
                    paper_ids=[linked_pid] if linked_pid else [],
                )
                semantic_node_count += 1
            elif linked_pid and linked_pid not in G.nodes[canonical_id]["paper_ids"]:
                G.nodes[canonical_id]["paper_ids"].append(linked_pid)

        raw_edges = semantic_graph_data.get("links") or semantic_graph_data.get("edges") or []
        for raw_edge in raw_edges:
            src = id_map.get(str(raw_edge.get("source") or ""))
            tgt = id_map.get(str(raw_edge.get("target") or ""))
            if not src or not tgt or src == tgt:
                continue
            conf = str(raw_edge.get("confidence") or "EXTRACTED").upper()
            if conf not in CONFIDENCE_RANK:
                conf = "INFERRED"
            score = float(raw_edge.get("confidence_score") or (1.0 if conf == "EXTRACTED" else 0.8))
            source_file = str(raw_edge.get("source_file") or "")
            pid = extract_paper_id_from_source(source_file, known_ids)
            merge_edge(
                G,
                src,
                tgt,
                relation=str(raw_edge.get("relation") or "related_to")[:100],
                confidence=conf,
                confidence_score=score,
                layer="semantic",
                source_file=source_file,
                paper_id=pid,
            )

        # Ensure every semantic node is linked to the paper(s) that mention it
        for nid, data in list(G.nodes(data=True)):
            if data.get("kind") == "paper":
                continue
            for pid in data.get("paper_ids") or []:
                paper_nid = f"paper:{pid}"
                if paper_nid in G and not G.has_edge(paper_nid, nid):
                    merge_edge(
                        G,
                        paper_nid,
                        nid,
                        relation="discusses",
                        confidence="EXTRACTED",
                        confidence_score=1.0,
                        layer="semantic",
                        source_file=f"papers/{pid}.md",
                        paper_id=pid,
                    )

    # 3. Deterministic citation edges (exact OpenAlex / S2 references & shared references)
    ref_sets = {p["id"]: set(p.get("references") or []) for p in papers}
    for paper in papers:
        pid = paper["id"]
        src = f"paper:{pid}"
        for ref in paper.get("references") or []:
            if ref in known_ids and ref != pid:
                merge_edge(
                    G,
                    src,
                    f"paper:{ref}",
                    relation="cites",
                    confidence="EXTRACTED",
                    confidence_score=1.0,
                    layer="citation",
                    source_file=f"papers/{pid}.md",
                    paper_id=pid,
                )

    paper_list = list(papers)
    for i in range(len(paper_list)):
        for j in range(i + 1, len(paper_list)):
            a, b = paper_list[i]["id"], paper_list[j]["id"]
            if G.has_edge(f"paper:{a}", f"paper:{b}"):
                continue
            shared = len(ref_sets[a] & ref_sets[b])
            if shared >= 2:
                score = min(0.95, 0.65 + 0.05 * shared)
                merge_edge(
                    G,
                    f"paper:{a}",
                    f"paper:{b}",
                    relation=f"shares_{shared}_references",
                    confidence="EXTRACTED",
                    confidence_score=score,
                    layer="citation",
                )

    # 4. Benchmarks discovered by Open Papers (always deterministic EXTRACTED)
    for paper in papers:
        pid = paper["id"]
        for bench in paper.get("benchmarks") or []:
            clean = str(bench).strip()
            if not clean:
                continue
            bid = f"benchmark:{slugify(clean)}"
            if bid not in G:
                G.add_node(
                    bid,
                    label=clean[:120],
                    kind="benchmark",
                    file_type="concept",
                    source_file=f"papers/{pid}.md",
                    paper_id=pid,
                    paper_ids=[pid],
                )
            elif pid not in G.nodes[bid]["paper_ids"]:
                G.nodes[bid]["paper_ids"].append(pid)
            merge_edge(
                G,
                f"paper:{pid}",
                bid,
                relation="evaluates_on",
                confidence="EXTRACTED",
                confidence_score=1.0,
                layer="semantic",
                source_file=f"papers/{pid}.md",
                paper_id=pid,
            )

    # 5. Structural fallback concepts & topics (when LLM extraction wasn't run or returned very few nodes)
    if semantic_node_count < 6:
        topic_counts: Counter[str] = Counter()
        for paper in papers:
            for t in paper.get("topics") or []:
                clean = str(t).strip()
                if clean:
                    topic_counts[clean] += 1
        for topic_name, count in topic_counts.most_common(14):
            if count < 2 and len(papers) >= 5:
                continue
            tid = f"topic:{slugify(topic_name)}"
            linked_pids = [p["id"] for p in papers if topic_name in (p.get("topics") or [])]
            if tid not in G:
                G.add_node(
                    tid,
                    label=topic_name[:120],
                    kind="topic",
                    file_type="concept",
                    source_file=f"papers/{linked_pids[0]}.md" if linked_pids else "",
                    paper_id=linked_pids[0] if linked_pids else "",
                    paper_ids=linked_pids,
                )
            for pid in linked_pids:
                merge_edge(
                    G,
                    f"paper:{pid}",
                    tid,
                    relation="in_topic",
                    confidence="EXTRACTED",
                    confidence_score=1.0,
                    layer="semantic",
                    source_file=f"papers/{pid}.md",
                    paper_id=pid,
                )

        # Key phrases / named methods from titles & abstracts
        phrases = extract_key_phrases(papers, topic)
        for label, pids in phrases.items():
            kind = infer_node_kind({}, label)
            cid = f"{kind}:{slugify(label)}"
            if cid not in G:
                G.add_node(
                    cid,
                    label=label[:120],
                    kind=kind,
                    file_type="concept",
                    source_file=f"papers/{pids[0]}.md",
                    paper_id=pids[0],
                    paper_ids=pids,
                )
            for pid in pids:
                merge_edge(
                    G,
                    f"paper:{pid}",
                    cid,
                    relation="mentions" if kind == "concept" else "uses_method",
                    confidence="EXTRACTED",
                    confidence_score=1.0,
                    layer="semantic",
                    source_file=f"papers/{pid}.md",
                    paper_id=pid,
                )

        # Co-occurrence edges between concepts that appear together in >=2 papers
        concept_nodes = [
            (nid, set(data.get("paper_ids") or []))
            for nid, data in G.nodes(data=True)
            if data.get("kind") != "paper" and len(data.get("paper_ids") or []) >= 2
        ]
        for i in range(len(concept_nodes)):
            for j in range(i + 1, len(concept_nodes)):
                nid_a, pids_a = concept_nodes[i]
                nid_b, pids_b = concept_nodes[j]
                overlap = pids_a & pids_b
                if len(overlap) >= 2:
                    conf_score = min(0.9, 0.65 + 0.08 * len(overlap))
                    merge_edge(
                        G,
                        nid_a,
                        nid_b,
                        relation="co_occurs_with",
                        confidence="INFERRED",
                        confidence_score=conf_score,
                        layer="semantic",
                    )

    # 6. Run Graphify's real Leiden clustering & analysis
    if G.number_of_nodes() == 0:
        communities: dict[int, list[str]] = {}
        cohesion_scores: dict[int, float] = {}
        community_labels: dict[int, str] = {}
        god_nodes_raw: list[dict[str, Any]] = []
        surprises_raw: list[dict[str, Any]] = []
        questions_raw: list[dict[str, Any]] = []
    else:
        communities = gc.cluster(G, resolution=1.0)
        cohesion_scores = gc.score_all(G, communities)
        raw_labels = gc.label_communities_by_hub(G, communities)
        community_labels = {}
        for cid, members in communities.items():
            # Prefer a non-paper concept/method/topic hub label for readable theme names
            concept_members = [m for m in members if G.nodes[m].get("kind") != "paper"]
            if concept_members:
                best_concept = max(concept_members, key=lambda m: G.degree(m))
                community_labels[cid] = str(G.nodes[best_concept].get("label") or raw_labels.get(cid, f"Theme {cid + 1}"))
            else:
                lbl = str(raw_labels.get(cid, f"Theme {cid + 1}"))
                community_labels[cid] = lbl.split(":")[0].strip() if ":" in lbl else lbl

        for cid, members in communities.items():
            for nid in members:
                G.nodes[nid]["community"] = cid

        god_nodes_raw = ga.god_nodes(G, top_n=12)
        surprises_raw = ga.surprising_connections(G, communities=communities, top_n=6)
        questions_raw = ga.suggest_questions(G, communities, community_labels, top_n=6)

    # 7. Export canonical Graphify artifacts (graph.json + GRAPH_REPORT.md)
    out_dir = workspace / "graphify-out"
    out_dir.mkdir(parents=True, exist_ok=True)
    graph_json_path = out_dir / "graph.json"
    ge.to_json(
        G,
        communities,
        str(graph_json_path),
        force=True,
        community_labels=community_labels,
    )

    detection_result = {
        "files": {"docs": [f"papers/{p['id']}.md" for p in papers]},
        "total_files": len(papers),
        "total_words": sum(len((p.get("abstract") or "").split()) for p in papers),
    }
    report_md = gr.generate(
        G,
        communities,
        cohesion_scores,
        community_labels,
        god_nodes_raw,
        surprises_raw,
        detection_result,
        {"input": 0, "output": 0},
        str(workspace),
        suggested_questions=questions_raw,
        min_community_size=2,
    )
    (out_dir / "GRAPH_REPORT.md").write_text(report_md, encoding="utf-8")
    (out_dir / ".graphify_labels.json").write_text(
        json.dumps({str(k): v for k, v in community_labels.items()}, indent=2),
        encoding="utf-8",
    )

    # 8. Build clean API response matching shared/research.ts
    nodes_out = []
    for nid, data in G.nodes(data=True):
        paper_ids = [pid for pid in (data.get("paper_ids") or []) if pid in known_ids]
        single_pid = data.get("paper_id") or (paper_ids[0] if paper_ids else None)
        node_obj: dict[str, Any] = {
            "id": nid,
            "label": str(data.get("label") or nid)[:300],
            "kind": infer_node_kind(data, str(data.get("label") or nid)),
            "community": int(data.get("community", 0)),
            "degree": int(G.degree(nid)),
            "paperIds": paper_ids[:50],
        }
        if data.get("source_file"):
            node_obj["sourceFile"] = str(data["source_file"])[:400]
        if single_pid:
            node_obj["paperId"] = str(single_pid)
        if data.get("citations") is not None:
            node_obj["citations"] = int(data["citations"])
        if "year" in data:
            node_obj["year"] = data["year"]
        if data.get("summary"):
            node_obj["summary"] = str(data["summary"])[:1000]
        nodes_out.append(node_obj)

    nodes_out.sort(key=lambda n: (-n["degree"], n["kind"] != "paper", n["label"].lower()))

    edges_out = []
    for u, v, data in G.edges(data=True):
        conf = str(data.get("confidence") or "EXTRACTED").upper()
        if conf not in CONFIDENCE_RANK:
            conf = "INFERRED"
        edge_obj: dict[str, Any] = {
            "source": u,
            "target": v,
            "relation": str(data.get("relation") or "related_to")[:160],
            "confidence": conf,
            "confidenceScore": round(float(data.get("confidence_score", 1.0 if conf == "EXTRACTED" else 0.8)), 3),
            "layer": "citation" if data.get("layer") == "citation" else "semantic",
        }
        if data.get("source_file"):
            edge_obj["sourceFile"] = str(data["source_file"])[:400]
        if data.get("paper_id"):
            edge_obj["paperId"] = str(data["paper_id"])
        edges_out.append(edge_obj)

    communities_out = []
    for cid, members in sorted(communities.items(), key=lambda kv: (-len(kv[1]), kv[0])):
        member_papers = sorted({
            pid
            for nid in members
            for pid in (G.nodes[nid].get("paper_ids") or [])
            if pid in known_ids
        })
        ranked_members = sorted(members, key=lambda m: (-G.degree(m), G.nodes[m].get("kind") == "paper"))
        top_labels = [str(G.nodes[m].get("label") or m)[:80] for m in ranked_members[:6]]
        concept_labels = [
            str(G.nodes[m].get("label") or m)[:60]
            for m in ranked_members
            if G.nodes[m].get("kind") != "paper"
        ][:5]
        bench_labels = [
            str(G.nodes[m].get("label") or m)[:50]
            for m in ranked_members
            if G.nodes[m].get("kind") == "benchmark"
        ][:4]
        comm_papers = sorted(
            [paper_by_id[pid] for pid in member_papers if pid in paper_by_id],
            key=lambda p: (-int(p.get("citations") or 0), p["id"]),
        )
        lead_papers = [
            f"{short_paper_label(p)} [{p['id']}]"
            for p in comm_papers[:3]
        ]
        summary_parts = [f"Cluster centered on {community_labels.get(cid, f'Theme {cid + 1}')} ({len(member_papers)} papers, {len(members)} graph nodes)."]
        if concept_labels:
            summary_parts.append(f"Key concepts and methods: {', '.join(concept_labels)}.")
        if bench_labels:
            summary_parts.append(f"Evaluation benchmarks: {', '.join(bench_labels)}.")
        if lead_papers:
            summary_parts.append(f"Representative works: {'; '.join(lead_papers)}.")
        communities_out.append({
            "id": int(cid),
            "label": str(community_labels.get(cid, f"Theme {cid + 1}"))[:200],
            "summary": " ".join(summary_parts)[:1150],
            "cohesion": round(float(cohesion_scores.get(cid, 0.0)), 3),
            "size": len(members),
            "nodeIds": ranked_members[:400],
            "paperIds": member_papers[:100],
            "topLabels": top_labels,
        })

    god_nodes_out = []
    for item in god_nodes_raw:
        nid = item.get("id")
        if not nid or nid not in G:
            # Match by label if graphify returned label-only dict
            lbl = item.get("label")
            nid = next((n for n, d in G.nodes(data=True) if d.get("label") == lbl), None)
        if not nid or nid not in G:
            continue
        data = G.nodes[nid]
        god_nodes_out.append({
            "id": nid,
            "label": str(data.get("label") or nid),
            "kind": infer_node_kind(data, str(data.get("label") or nid)),
            "edges": int(item.get("edges") or G.degree(nid)),
            "community": int(data.get("community", 0)),
            **({"paperId": str(data["paper_id"])} if data.get("paper_id") else {}),
        })

    bridges_out = []
    for item in surprises_raw:
        src_lbl = str(item.get("source") or "")
        tgt_lbl = str(item.get("target") or "")
        src_id = next((n for n, d in G.nodes(data=True) if d.get("label") == src_lbl or n == src_lbl), None)
        tgt_id = next((n for n, d in G.nodes(data=True) if d.get("label") == tgt_lbl or n == tgt_lbl), None)
        if not src_id or not tgt_id:
            continue
        conf = str(item.get("confidence") or "INFERRED").upper()
        if conf not in CONFIDENCE_RANK:
            conf = "INFERRED"
        bridges_out.append({
            "sourceId": src_id,
            "sourceLabel": str(G.nodes[src_id].get("label") or src_id),
            "targetId": tgt_id,
            "targetLabel": str(G.nodes[tgt_id].get("label") or tgt_id),
            "relation": str(item.get("relation") or "connects"),
            "confidence": conf,
            "score": round(float(item.get("score") or 0.0), 3),
            "why": str(item.get("why") or "Connects distinct research themes.")[:400],
        })

    suggested_out = []
    for q in questions_raw[:5]:
        q_text = str(q.get("question") or "").strip()
        if q_text:
            suggested_out.append({
                "question": q_text[:400],
                "why": str(q.get("why") or "Derived from graph structure.")[:400],
                "type": str(q.get("type") or "graph")[:80],
            })
    if len(suggested_out) < 3:
        hub_names = [g["label"] for g in god_nodes_out if g["kind"] != "paper"][:3]
        if len(hub_names) >= 2:
            suggested_out.append({
                "question": f"How do {hub_names[0]} and {hub_names[1]} relate across these papers?",
                "why": "Compares the two most connected concepts in the topic graph.",
                "type": "comparison",
            })
        suggested_out.append({
            "question": f"What are the main methodological approaches and trade-offs in {topic}?",
            "why": "Synthesizes the primary themes discovered by community clustering.",
            "type": "synthesis",
        })
        suggested_out.append({
            "question": f"Which benchmarks and evaluation setups appear most often in these papers?",
            "why": "Inspects evaluation coverage across the literature.",
            "type": "evaluation",
        })

    now_iso = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"
    try:
        g_ver = importlib.metadata.version("graphifyy")
    except Exception:
        g_ver = "unknown"

    payload = {
        "ok": True,
        "graph": {
            "meta": {
                "topicId": manifest["topicId"],
                "topic": topic,
                "provider": manifest.get("provider", "openalex"),
                "llmBackend": args.backend or "none",
                "extractionMode": extraction_mode,
                "builtAt": manifest.get("builtAt", now_iso),
                "updatedAt": now_iso,
                "paperCount": len(papers),
                "pdfIndexedCount": sum(1 for p in papers if p.get("pdfIndexed")),
                "nodeCount": len(nodes_out),
                "edgeCount": len(edges_out),
                "communityCount": len(communities_out),
                "graphifyVersion": g_ver,
                **({"warning": warning} if warning else {}),
            },
            "papers": papers,
            "nodes": nodes_out,
            "edges": edges_out,
            "communities": communities_out,
            "godNodes": god_nodes_out,
            "bridges": bridges_out,
            "suggestedQuestions": suggested_out[:6],
            "reportMarkdown": report_md[:180_000],
        },
    }
    print(json.dumps(payload))
    return 0


def load_nx_graph(graph_path: Path) -> nx.Graph:
    data = json.loads(graph_path.read_text(encoding="utf-8"))
    edge_key = "links" if "links" in data else "edges"
    return json_graph.node_link_graph(data, edges=edge_key)


def resolve_node(G: nx.Graph, query: str) -> str | None:
    q = query.strip()
    if not q:
        return None
    if q in G:
        return q
    q_low = q.lower()
    # Exact label match
    for nid, data in G.nodes(data=True):
        if str(data.get("label") or "").lower() == q_low:
            return nid
    # Substring + fuzzy match weighted by degree
    best_id = None
    best_score = 0.0
    for nid, data in G.nodes(data=True):
        label = str(data.get("label") or nid).lower()
        score = float(fuzz.partial_ratio(q_low, label))
        if q_low in label or q_low in nid.lower():
            score += 20.0
        score += min(10.0, G.degree(nid) * 0.5)
        if score > best_score:
            best_score = score
            best_id = nid
    return best_id if best_score >= 58.0 else None


def query_command(args: argparse.Namespace) -> int:
    graph_path = Path(args.graph).resolve()
    if not graph_path.exists():
        print(json.dumps({"ok": False, "error": "Graph file not found"}))
        return 1
    G = load_nx_graph(graph_path)
    question = args.question.strip()
    tokens = [t for t in re.findall(r"[a-z0-9-]+", question.lower()) if len(t) >= 3 and t not in STOPWORDS]

    seeds: list[tuple[float, str]] = []
    if args.seed:
        for s in args.seed:
            resolved = resolve_node(G, s)
            if resolved:
                seeds.append((200.0, resolved))

    if not seeds:
        for nid, data in G.nodes(data=True):
            label = str(data.get("label") or nid).lower()
            summary = str(data.get("summary") or "").lower()
            score = 0.0
            for tok in tokens:
                if tok in label:
                    score += 30.0
                elif tok in summary:
                    score += 8.0
            if tokens:
                score += fuzz.partial_ratio(" ".join(tokens), label) * 0.25
            if score >= 28.0:
                score += min(8.0, G.degree(nid) * 0.4)
                seeds.append((score, nid))

    seeds.sort(key=lambda item: (-item[0], item[1]))
    seed_ids = [nid for _score, nid in seeds[:6]]
    if not seed_ids:
        # Fallback to top god nodes so the agent still gets the core topic hubs
        seed_ids = sorted(G.nodes(), key=lambda n: -G.degree(n))[:5]

    visited: dict[str, int] = {nid: 0 for nid in seed_ids}
    frontier = list(seed_ids)
    max_depth = max(1, min(4, int(args.depth)))
    max_nodes = max(5, min(60, int(args.max_nodes)))

    for depth in range(1, max_depth + 1):
        next_frontier: list[tuple[float, str]] = []
        for u in frontier:
            for v in G.neighbors(u):
                if v in visited:
                    continue
                edata = G[u][v]
                conf_w = float(edata.get("confidence_score", 0.8))
                priority = conf_w * 10.0 + min(5.0, G.degree(v) * 0.3)
                next_frontier.append((priority, v))
        next_frontier.sort(key=lambda item: (-item[0], item[1]))
        added = []
        for _prio, v in next_frontier:
            if v in visited:
                continue
            if len(visited) >= max_nodes:
                break
            visited[v] = depth
            added.append(v)
        frontier = added
        if len(visited) >= max_nodes or not frontier:
            break

    sub = G.subgraph(visited.keys())
    nodes_out = []
    paper_ids: set[str] = set()
    for nid, data in sub.nodes(data=True):
        pids = list(data.get("paper_ids") or [])
        if data.get("paper_id") and data["paper_id"] not in pids:
            pids.append(data["paper_id"])
        for pid in pids:
            if pid:
                paper_ids.add(pid)
        nodes_out.append({
            "id": nid,
            "label": str(data.get("label") or nid),
            "kind": infer_node_kind(data, str(data.get("label") or nid)),
            "community": int(data.get("community", 0)),
            "degree": int(G.degree(nid)),
            "hop": visited[nid],
            "paperIds": pids[:20],
        })
    nodes_out.sort(key=lambda n: (n["hop"], -n["degree"], n["label"].lower()))

    edges_out = []
    for u, v, data in sub.edges(data=True):
        edges_out.append({
            "source": u,
            "sourceLabel": str(G.nodes[u].get("label") or u),
            "target": v,
            "targetLabel": str(G.nodes[v].get("label") or v),
            "relation": str(data.get("relation") or "related_to"),
            "confidence": str(data.get("confidence") or "EXTRACTED"),
            "confidenceScore": float(data.get("confidence_score", 1.0)),
            "layer": str(data.get("layer") or "semantic"),
            "paperId": str(data.get("paper_id") or "") or None,
        })

    print(json.dumps({
        "ok": True,
        "question": question,
        "seedIds": seed_ids,
        "nodes": nodes_out,
        "edges": edges_out,
        "paperIds": sorted(paper_ids),
    }))
    return 0


def path_command(args: argparse.Namespace) -> int:
    graph_path = Path(args.graph).resolve()
    if not graph_path.exists():
        print(json.dumps({"ok": False, "error": "Graph file not found"}))
        return 1
    G = load_nx_graph(graph_path)
    src = resolve_node(G, args.from_node)
    tgt = resolve_node(G, args.to_node)
    if not src or not tgt:
        print(json.dumps({
            "ok": True,
            "path": {
                "found": False,
                "fromLabel": args.from_node,
                "toLabel": args.to_node,
                "hops": 0,
                "nodeIds": [],
                "steps": [],
                "message": f"Could not match {'source' if not src else 'target'} node in this topic graph.",
            },
        }))
        return 0

    try:
        node_ids = nx.shortest_path(G, src, tgt)
    except nx.NetworkXNoPath:
        print(json.dumps({
            "ok": True,
            "path": {
                "found": False,
                "fromLabel": str(G.nodes[src].get("label") or src),
                "toLabel": str(G.nodes[tgt].get("label") or tgt),
                "hops": 0,
                "nodeIds": [src, tgt],
                "steps": [],
                "message": "No path connects these two nodes in the current topic graph.",
            },
        }))
        return 0

    steps = []
    weakest = "EXTRACTED"
    for i in range(len(node_ids) - 1):
        u, v = node_ids[i], node_ids[i + 1]
        data = G[u][v]
        conf = str(data.get("confidence") or "EXTRACTED").upper()
        if conf not in CONFIDENCE_RANK:
            conf = "INFERRED"
        if CONFIDENCE_RANK[conf] < CONFIDENCE_RANK[weakest]:
            weakest = conf
        steps.append({
            "fromId": u,
            "fromLabel": str(G.nodes[u].get("label") or u),
            "toId": v,
            "toLabel": str(G.nodes[v].get("label") or v),
            "relation": str(data.get("relation") or "related_to"),
            "confidence": conf,
            "confidenceScore": float(data.get("confidence_score", 1.0 if conf == "EXTRACTED" else 0.8)),
            **({"paperId": str(data["paper_id"])} if data.get("paper_id") else {}),
        })

    print(json.dumps({
        "ok": True,
        "path": {
            "found": True,
            "fromLabel": str(G.nodes[src].get("label") or src),
            "toLabel": str(G.nodes[tgt].get("label") or tgt),
            "hops": max(0, len(node_ids) - 1),
            "weakestConfidence": weakest,
            "nodeIds": node_ids,
            "steps": steps,
        },
    }))
    return 0


def explain_command(args: argparse.Namespace) -> int:
    graph_path = Path(args.graph).resolve()
    if not graph_path.exists():
        print(json.dumps({"ok": False, "error": "Graph file not found"}))
        return 1
    G = load_nx_graph(graph_path)
    nid = resolve_node(G, args.node)
    if not nid:
        print(json.dumps({"ok": True, "found": False, "query": args.node}))
        return 0

    data = G.nodes[nid]
    neighbors = []
    for nb in G.neighbors(nid):
        edata = G[nid][nb]
        ndata = G.nodes[nb]
        neighbors.append({
            "id": nb,
            "label": str(ndata.get("label") or nb),
            "kind": infer_node_kind(ndata, str(ndata.get("label") or nb)),
            "relation": str(edata.get("relation") or "related_to"),
            "confidence": str(edata.get("confidence") or "EXTRACTED"),
            "confidenceScore": float(edata.get("confidence_score", 1.0)),
            "paperId": str(ndata.get("paper_id") or edata.get("paper_id") or "") or None,
        })
    neighbors.sort(key=lambda item: (-item["confidenceScore"], item["label"].lower()))

    print(json.dumps({
        "ok": True,
        "found": True,
        "node": {
            "id": nid,
            "label": str(data.get("label") or nid),
            "kind": infer_node_kind(data, str(data.get("label") or nid)),
            "community": int(data.get("community", 0)),
            "degree": int(G.degree(nid)),
            "paperIds": list(data.get("paper_ids") or []),
            "summary": str(data.get("summary") or ""),
        },
        "neighbors": neighbors[:30],
    }))
    return 0


def version_command(_args: argparse.Namespace) -> int:
    try:
        ver = importlib.metadata.version("graphifyy")
    except Exception:
        ver = "unknown"
    print(json.dumps({"ok": True, "version": ver}))
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Open Papers Graphify bridge")
    sub = parser.add_subparsers(dest="command", required=True)

    sub.add_parser("version")

    p_build = sub.add_parser("build")
    p_build.add_argument("--workspace", required=True)
    p_build.add_argument("--mode", choices=["auto", "llm", "structural"], default="auto")
    p_build.add_argument("--backend", default="none")
    p_build.add_argument("--model", default=None)
    p_build.add_argument("--timeout", type=int, default=120)

    p_query = sub.add_parser("query")
    p_query.add_argument("--graph", required=True)
    p_query.add_argument("--question", required=True)
    p_query.add_argument("--depth", type=int, default=2)
    p_query.add_argument("--max-nodes", type=int, default=28)
    p_query.add_argument("--seed", action="append", default=[])

    p_path = sub.add_parser("path")
    p_path.add_argument("--graph", required=True)
    p_path.add_argument("--from", dest="from_node", required=True)
    p_path.add_argument("--to", dest="to_node", required=True)

    p_explain = sub.add_parser("explain")
    p_explain.add_argument("--graph", required=True)
    p_explain.add_argument("--node", required=True)

    args = parser.parse_args()
    if args.command == "version":
        return version_command(args)
    if args.command == "build":
        return build_command(args)
    if args.command == "query":
        return query_command(args)
    if args.command == "path":
        return path_command(args)
    if args.command == "explain":
        return explain_command(args)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
