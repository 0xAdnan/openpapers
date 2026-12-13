import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import {
  forceCollide,
  forceLink,
  forceManyBody,
  forceSimulation,
  forceX,
  forceY,
  type Simulation,
  type SimulationLinkDatum,
  type SimulationNodeDatum,
} from 'd3-force';
import { Maximize2, Minus, Plus } from 'lucide-react';
import type { ResearchCommunity, ResearchEdge, ResearchNode } from '../../shared/research.ts';

export const COMMUNITY_PALETTE = [
  '#1b6593',
  '#1f827c',
  '#843b62',
  '#b06a29',
  '#3b7a57',
  '#a84a3d',
  '#4c5e8a',
  '#60727c',
];

export function communityColor(communityId: number): string {
  return COMMUNITY_PALETTE[Math.abs(communityId) % COMMUNITY_PALETTE.length];
}

interface SimNode extends SimulationNodeDatum {
  id: string;
  label: string;
  fullLabel: string;
  kind: ResearchNode['kind'];
  community: number;
  degree: number;
  citations: number;
  radius: number;
  pillWidth: number;
  x: number;
  y: number;
}

interface SimEdge extends SimulationLinkDatum<SimNode> {
  source: SimNode;
  target: SimNode;
  relation: string;
  confidence: ResearchEdge['confidence'];
  layer: ResearchEdge['layer'];
  key: number;
}

interface Camera {
  x: number;
  y: number;
  scale: number;
}

interface Gesture {
  pointerId: number;
  startX: number;
  startY: number;
  lastX: number;
  lastY: number;
  moved: boolean;
  node?: SimNode;
}

export interface ResearchCanvasProps {
  nodes: ResearchNode[];
  edges: ResearchEdge[];
  communities?: ResearchCommunity[];
  selectedNodeId: string | null;
  highlightedNodeIds: Set<string>;
  activeCommunity: number | null;
  nodeFilter: 'all' | 'paper' | 'concept';
  edgeFilter: 'all' | 'citation' | 'semantic';
  onSelectNode: (id: string | null) => void;
}

function shortPaperPillLabel(node: ResearchNode): string {
  const colon = node.label.indexOf(':');
  const base = colon > 0 ? node.label.slice(0, colon).trim() : node.label.slice(0, 20).trim();
  // Format "Zhang (2026)" -> "Zhang 2026"
  return base.replace(/\s*\((\d{4}|n\.d\.)\)/, ' $1').slice(0, 22);
}

function shortConceptLabel(node: ResearchNode): string {
  return node.label.length > 24 ? `${node.label.slice(0, 22).trim()}…` : node.label;
}

function formatRelation(rel: string): string {
  return rel.replace(/_/g, ' ').replace(/\bshares (\d+) references\b/, '$1 shared refs');
}

function convexHull(points: Array<[number, number]>): Array<[number, number]> {
  if (points.length <= 2) return points;
  const sorted = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o: [number, number], a: [number, number], b: [number, number]) =>
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower: Array<[number, number]> = [];
  for (const p of sorted) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper: Array<[number, number]> = [];
  for (let i = sorted.length - 1; i >= 0; i--) {
    const p = sorted[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

function smoothHullPath(points: Array<[number, number]>, pad: number): { d: string; labelX: number; labelY: number } | null {
  if (points.length < 2) return null;
  let cx = 0;
  let cy = 0;
  for (const [x, y] of points) {
    cx += x;
    cy += y;
  }
  cx /= points.length;
  cy /= points.length;

  const hull = points.length >= 3 ? convexHull(points) : points;
  const expanded: Array<[number, number]> = hull.map(([x, y]) => {
    const dx = x - cx;
    const dy = y - cy;
    const len = Math.hypot(dx, dy) || 1;
    return [x + (dx / len) * pad, y + (dy / len) * pad];
  });

  if (expanded.length === 2) {
    const [a, b] = expanded;
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len = Math.hypot(dx, dy) || 1;
    const nx = (-dy / len) * (pad * 0.7);
    const ny = (dx / len) * (pad * 0.7);
    const quad: Array<[number, number]> = [
      [a[0] + nx, a[1] + ny],
      [b[0] + nx, b[1] + ny],
      [b[0] - nx, b[1] - ny],
      [a[0] - nx, a[1] - ny],
    ];
    return buildClosedCurve(quad);
  }
  return buildClosedCurve(expanded);
}

function buildClosedCurve(pts: Array<[number, number]>): { d: string; labelX: number; labelY: number } {
  const n = pts.length;
  const mids = pts.map((p, i) => {
    const next = pts[(i + 1) % n];
    return [(p[0] + next[0]) / 2, (p[1] + next[1]) / 2] as [number, number];
  });
  let d = `M ${mids[n - 1][0].toFixed(1)} ${mids[n - 1][1].toFixed(1)}`;
  for (let i = 0; i < n; i++) {
    d += ` Q ${pts[i][0].toFixed(1)} ${pts[i][1].toFixed(1)} ${mids[i][0].toFixed(1)} ${mids[i][1].toFixed(1)}`;
  }
  d += ' Z';

  let minY = Infinity;
  let sumX = 0;
  for (const [x, y] of pts) {
    if (y < minY) minY = y;
    sumX += x;
  }
  return { d, labelX: sumX / n, labelY: minY - 6 };
}

function curvedEdgePath(edge: SimEdge): { d: string; midX: number; midY: number } {
  const x1 = edge.source.x;
  const y1 = edge.source.y;
  const x2 = edge.target.x;
  const y2 = edge.target.y;
  const dx = x2 - x1;
  const dy = y2 - y1;
  const dist = Math.hypot(dx, dy) || 1;
  const bend = Math.min(34, dist * 0.14) * (edge.key % 2 === 0 ? 1 : -1);
  const mx = (x1 + x2) / 2;
  const my = (y1 + y2) / 2;
  const cx = mx + (-dy / dist) * bend;
  const cy = my + (dx / dist) * bend;
  // Exact midpoint on quadratic Bezier at t = 0.5
  const midX = 0.25 * x1 + 0.5 * cx + 0.25 * x2;
  const midY = 0.25 * y1 + 0.5 * cy + 0.25 * y2;
  return {
    d: `M ${x1.toFixed(1)} ${y1.toFixed(1)} Q ${cx.toFixed(1)} ${cy.toFixed(1)} ${x2.toFixed(1)} ${y2.toFixed(1)}`,
    midX,
    midY,
  };
}

function fitCamera(nodes: SimNode[], size: { width: number; height: number }): Camera {
  if (!nodes.length) return { x: size.width / 2, y: size.height / 2, scale: 1 };
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const n of nodes) {
    const hw = n.kind === 'paper' ? n.pillWidth / 2 + 12 : n.radius + 26;
    const hh = n.kind === 'paper' ? 18 : n.radius + 20;
    minX = Math.min(minX, n.x - hw);
    maxX = Math.max(maxX, n.x + hw);
    minY = Math.min(minY, n.y - hh - 14);
    maxY = Math.max(maxY, n.y + hh);
  }
  const width = Math.max(1, maxX - minX);
  const height = Math.max(1, maxY - minY);
  const padX = Math.min(64, size.width * 0.06);
  const padY = Math.min(72, size.height * 0.08);
  const scale = Math.max(0.45, Math.min(1.45, (size.width - padX * 2) / width, (size.height - padY * 2) / height));
  return {
    x: size.width / 2 - ((minX + maxX) / 2) * scale,
    y: size.height / 2 - ((minY + maxY) / 2) * scale,
    scale,
  };
}

export default function ResearchCanvas({
  nodes,
  edges,
  communities = [],
  selectedNodeId,
  highlightedNodeIds,
  activeCommunity,
  nodeFilter,
  edgeFilter,
  onSelectNode,
}: ResearchCanvasProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const simRef = useRef<Simulation<SimNode, SimEdge> | null>(null);
  const gestureRef = useRef<Gesture | null>(null);
  const suppressClickRef = useRef(false);
  const shadowId = useId();
  const dotGridId = useId();

  const [size, setSize] = useState({ width: 0, height: 0 });
  const [camera, setCamera] = useState<Camera>({ x: 340, y: 250, scale: 1 });
  const hasAutoFitRef = useRef(false);
  const [dragging, setDragging] = useState(false);
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const [layout, setLayout] = useState<{ nodes: SimNode[]; edges: SimEdge[] }>({ nodes: [], edges: [] });

  const communityLabels = useMemo(
    () => new Map(communities.map(c => [c.id, c.label])),
    [communities],
  );

  const filtered = useMemo(() => {
    const keptNodes = nodes.filter(n => {
      if (nodeFilter === 'paper') return n.kind === 'paper';
      if (nodeFilter === 'concept') return n.kind !== 'paper';
      return true;
    }).slice(0, 110);
    const idSet = new Set(keptNodes.map(n => n.id));
    const keptEdges = edges.filter(e => {
      if (!idSet.has(e.source) || !idSet.has(e.target)) return false;
      if (edgeFilter === 'citation') return e.layer === 'citation';
      if (edgeFilter === 'semantic') return e.layer === 'semantic';
      return true;
    });
    return { nodes: keptNodes, edges: keptEdges };
  }, [nodes, edges, nodeFilter, edgeFilter]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const update = () => {
      const rect = host.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) setSize({ width: rect.width, height: rect.height });
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(host);
    return () => ro.disconnect();
  }, []);

  const layoutSignature = useMemo(() => JSON.stringify({
    n: filtered.nodes.map(n => [n.id, n.degree, n.community, n.kind]),
    e: filtered.edges.map(e => [e.source, e.target, e.layer, e.confidence]),
  }), [filtered]);

  useEffect(() => {
    simRef.current?.stop();
    const maxDeg = Math.max(1, ...filtered.nodes.map(n => n.degree));

    // Only real multi-node themes get orbital anchors; disconnected 1-node orphans stay compact
    const commCounts = new Map<number, number>();
    for (const n of filtered.nodes) {
      commCounts.set(n.community, (commCounts.get(n.community) ?? 0) + 1);
    }
    const majorComms = [...commCounts.entries()]
      .filter(([, count]) => count >= 2)
      .sort((a, b) => b[1] - a[1] || a[0] - b[0])
      .map(([cid]) => cid);

    const aspect = size.width > 0 && size.height > 0 ? Math.max(1.0, Math.min(1.65, size.width / size.height)) : 1.35;
    const baseRadius = majorComms.length <= 1 ? 0 : 105 + Math.min(115, majorComms.length * 16);
    const anchors = new Map<number, { x: number; y: number }>();
    majorComms.forEach((cid, idx) => {
      const angle = (idx / Math.max(1, majorComms.length)) * Math.PI * 2 - Math.PI / 2;
      anchors.set(cid, {
        x: Math.cos(angle) * baseRadius * aspect,
        y: Math.sin(angle) * baseRadius * 0.85,
      });
    });

    // Place any single-node isolated papers in a tidy compact column near the bottom-left edge of the core
    const orphanNodes = filtered.nodes.filter(n => (commCounts.get(n.community) ?? 0) < 2);
    const orphanTargets = new Map<string, { x: number; y: number }>();
    orphanNodes.forEach((n, idx) => {
      const cols = Math.max(1, Math.min(2, Math.ceil(orphanNodes.length / 4)));
      const col = idx % cols;
      const row = Math.floor(idx / cols);
      orphanTargets.set(n.id, {
        x: -baseRadius * aspect - 65 - col * 115,
        y: (row - (Math.ceil(orphanNodes.length / cols) - 1) / 2) * 44,
      });
    });

    const simNodes: SimNode[] = filtered.nodes.map((n, i) => {
      const label = n.kind === 'paper' ? shortPaperPillLabel(n) : shortConceptLabel(n);
      const pillWidth = Math.max(82, Math.min(144, label.length * 6.3 + 26));
      const orphanPos = orphanTargets.get(n.id);
      const anchor = orphanPos ?? anchors.get(n.community) ?? { x: 0, y: 0 };
      const jitterAngle = (i * 2.39996) % (Math.PI * 2);
      const jitterR = orphanPos ? 2 : 18 + (i % 4) * 12;
      return {
        id: n.id,
        label,
        fullLabel: n.label,
        kind: n.kind,
        community: n.community,
        degree: n.degree,
        citations: n.citations ?? 0,
        radius: n.kind === 'paper'
          ? 14
          : 7.5 + Math.min(9.5, Math.sqrt(n.degree / maxDeg) * 9.5),
        pillWidth,
        x: anchor.x + Math.cos(jitterAngle) * jitterR,
        y: anchor.y + Math.sin(jitterAngle) * jitterR,
      };
    });

    const byId = new Map(simNodes.map(n => [n.id, n]));
    const simEdges: SimEdge[] = [];
    for (const e of filtered.edges) {
      const s = byId.get(e.source);
      const t = byId.get(e.target);
      if (s && t && s !== t) {
        simEdges.push({
          source: s,
          target: t,
          relation: e.relation,
          confidence: e.confidence,
          layer: e.layer,
          key: simEdges.length,
        });
      }
    }

    const sim = forceSimulation<SimNode, SimEdge>(simNodes)
      .force(
        'link',
        forceLink<SimNode, SimEdge>(simEdges)
          .id(d => d.id)
          .distance(d => {
            const sameComm = d.source.community === d.target.community;
            if (d.layer === 'citation') return sameComm ? 82 : 128;
            return sameComm ? 68 : 120;
          })
          .strength(d => (d.source.community === d.target.community ? 0.42 : 0.12)),
      )
      .force('charge', forceManyBody<SimNode>().strength(d => (orphanTargets.has(d.id) ? -45 : d.kind === 'paper' ? -185 : -140)))
      .force('collide', forceCollide<SimNode>(d => (d.kind === 'paper' ? d.pillWidth * 0.42 + 10 : d.radius + 22)).iterations(3))
      .force('x', forceX<SimNode>(d => (orphanTargets.get(d.id)?.x ?? anchors.get(d.community)?.x ?? 0)).strength(d => (orphanTargets.has(d.id) ? 0.55 : 0.22)))
      .force('y', forceY<SimNode>(d => (orphanTargets.get(d.id)?.y ?? anchors.get(d.community)?.y ?? 0)).strength(d => (orphanTargets.has(d.id) ? 0.55 : 0.22)))
      .stop();

    for (let i = 0; i < 220; i++) sim.tick();
    simRef.current = sim;
    hasAutoFitRef.current = false;
    setLayout({ nodes: [...simNodes], edges: [...simEdges] });
    if (size.width > 0 && size.height > 0) {
      hasAutoFitRef.current = true;
      setCamera(fitCamera(simNodes, size));
    }
    return () => { sim.stop(); };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layoutSignature]);

  // Refit once the real container dimensions are measured by ResizeObserver
  useEffect(() => {
    if (size.width > 0 && size.height > 0 && layout.nodes.length > 0 && !hasAutoFitRef.current) {
      hasAutoFitRef.current = true;
      setCamera(fitCamera(layout.nodes, size));
    }
  }, [size, layout.nodes]);

  // Compute soft theme backdrop hulls
  const themeHulls = useMemo(() => {
    const byComm = new Map<number, SimNode[]>();
    for (const n of layout.nodes) {
      const list = byComm.get(n.community) ?? [];
      list.push(n);
      byComm.set(n.community, list);
    }
    const hulls: Array<{ id: number; label: string; color: string; d: string; labelX: number; labelY: number }> = [];
    for (const [cid, list] of byComm) {
      if (list.length < 2) continue;
      const pts: Array<[number, number]> = list.map(n => [n.x, n.y]);
      const shape = smoothHullPath(pts, 44);
      if (!shape) continue;
      hulls.push({
        id: cid,
        label: communityLabels.get(cid) ?? `Theme ${cid + 1}`,
        color: communityColor(cid),
        ...shape,
      });
    }
    return hulls;
  }, [layout.nodes, communityLabels]);

  const primaryFocusId = hoveredNodeId ?? selectedNodeId;

  const activeFocusSet = useMemo(() => {
    const set = new Set<string>();
    if (highlightedNodeIds.size > 0) {
      for (const id of highlightedNodeIds) set.add(id);
    }
    if (primaryFocusId) {
      set.add(primaryFocusId);
      for (const e of layout.edges) {
        if (e.source.id === primaryFocusId) set.add(e.target.id);
        if (e.target.id === primaryFocusId) set.add(e.source.id);
      }
    }
    if (activeCommunity !== null) {
      for (const n of layout.nodes) {
        if (n.community === activeCommunity) set.add(n.id);
      }
    }
    return set;
  }, [highlightedNodeIds, primaryFocusId, activeCommunity, layout]);

  const hasFocus = activeFocusSet.size > 0;

  function zoomBy(factor: number) {
    setCamera(prev => {
      const nextScale = Math.max(0.2, Math.min(3.5, prev.scale * factor));
      const cx = size.width / 2;
      const cy = size.height / 2;
      const worldX = (cx - prev.x) / prev.scale;
      const worldY = (cy - prev.y) / prev.scale;
      return { x: cx - worldX * nextScale, y: cy - worldY * nextScale, scale: nextScale };
    });
  }

  function handlePointerDown(event: ReactPointerEvent<SVGSVGElement>) {
    if (event.button !== 0) return;
    const target = (event.target as Element).closest<SVGGElement>('[data-node-id]');
    const nodeId = target?.dataset.nodeId;
    const node = nodeId ? layout.nodes.find(n => n.id === nodeId) : undefined;
    gestureRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      lastX: event.clientX,
      lastY: event.clientY,
      moved: false,
      node,
    };
    svgRef.current?.setPointerCapture(event.pointerId);
    setDragging(true);
  }

  function handlePointerMove(event: ReactPointerEvent<SVGSVGElement>) {
    const g = gestureRef.current;
    if (!g || g.pointerId !== event.pointerId) return;
    const dx = event.clientX - g.lastX;
    const dy = event.clientY - g.lastY;
    g.lastX = event.clientX;
    g.lastY = event.clientY;
    if (Math.hypot(event.clientX - g.startX, event.clientY - g.startY) > 4) {
      g.moved = true;
    }
    if (g.node) {
      g.node.x += dx / camera.scale;
      g.node.y += dy / camera.scale;
      setLayout(prev => ({ nodes: [...prev.nodes], edges: prev.edges }));
    } else {
      setCamera(prev => ({ ...prev, x: prev.x + dx, y: prev.y + dy }));
    }
  }

  function handlePointerUp(event: ReactPointerEvent<SVGSVGElement>) {
    const g = gestureRef.current;
    if (!g || g.pointerId !== event.pointerId) return;
    gestureRef.current = null;
    setDragging(false);
    if (g.moved) {
      suppressClickRef.current = true;
      setTimeout(() => { suppressClickRef.current = false; }, 0);
    }
  }

  function handleWheel(event: React.WheelEvent<SVGSVGElement>) {
    event.preventDefault();
    const rect = svgRef.current?.getBoundingClientRect();
    if (!rect) return;
    const factor = event.deltaY < 0 ? 1.13 : 0.88;
    const px = event.clientX - rect.left;
    const py = event.clientY - rect.top;
    setCamera(prev => {
      const nextScale = Math.max(0.2, Math.min(3.5, prev.scale * factor));
      const wx = (px - prev.x) / prev.scale;
      const wy = (py - prev.y) / prev.scale;
      return { x: px - wx * nextScale, y: py - wy * nextScale, scale: nextScale };
    });
  }

  // Render active/selected nodes on top of background nodes
  const orderedNodes = useMemo(() => {
    return [...layout.nodes].sort((a, b) => {
      const rank = (n: SimNode) =>
        (n.id === selectedNodeId ? 4 : 0) +
        (n.id === hoveredNodeId ? 3 : 0) +
        (highlightedNodeIds.has(n.id) ? 2 : 0) +
        (n.kind === 'paper' ? 1 : 0);
      return rank(a) - rank(b);
    });
  }, [layout.nodes, selectedNodeId, hoveredNodeId, highlightedNodeIds]);

  const edgeCurves = useMemo(() => layout.edges.map(edge => ({ edge, ...curvedEdgePath(edge) })), [layout.edges]);

  return (
    <div className="research-canvas-host" ref={hostRef}>
      <svg
        ref={svgRef}
        className={`research-svg${dragging ? ' dragging' : ''}`}
        role="img"
        aria-label="Topic literature map showing connected papers, concepts, and themes"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onWheel={handleWheel}
        onClick={event => {
          if (suppressClickRef.current) return;
          if (!(event.target as Element).closest('[data-node-id]')) onSelectNode(null);
        }}
      >
        <defs>
          <pattern id={dotGridId} width="24" height="24" patternUnits="userSpaceOnUse">
            <circle cx="1.5" cy="1.5" r="1" fill="#dbe4ea" />
          </pattern>
          <filter id={shadowId} x="-20%" y="-20%" width="140%" height="150%">
            <feDropShadow dx="0" dy="1.5" stdDeviation="2.2" floodColor="#142b36" floodOpacity="0.1" />
          </filter>
        </defs>

        <rect width="100%" height="100%" fill="#f9fbfc" />
        <rect width="100%" height="100%" fill={`url(#${dotGridId})`} />

        <g transform={`translate(${camera.x}, ${camera.y}) scale(${camera.scale})`}>
          {/* 1. Soft theme backdrop regions */}
          <g className="research-hulls" aria-hidden="true">
            {themeHulls.map(hull => {
              const isSelectedTheme = activeCommunity === hull.id;
              const isDimmedTheme = activeCommunity !== null && activeCommunity !== hull.id;
              return (
                <g key={hull.id} style={{ opacity: isDimmedTheme ? 0.3 : 1 }}>
                  <path
                    d={hull.d}
                    fill={hull.color}
                    fillOpacity={isSelectedTheme ? 0.095 : 0.048}
                    stroke={hull.color}
                    strokeOpacity={isSelectedTheme ? 0.36 : 0.18}
                    strokeWidth={isSelectedTheme ? 1.5 : 1}
                    strokeDasharray="5 4"
                  />
                  <text
                    x={hull.labelX}
                    y={hull.labelY}
                    textAnchor="middle"
                    className="research-hull-label"
                    fill={hull.color}
                    fontSize={Math.max(10, Math.min(13, 11.5 / Math.sqrt(Math.max(0.55, camera.scale))))}
                  >
                    {hull.label.length > 34 ? `${hull.label.slice(0, 32)}…` : hull.label}
                  </text>
                </g>
              );
            })}
          </g>

          {/* 2. Curved edges */}
          <g className="research-edges">
            {edgeCurves.map(({ edge, d }) => {
              const isDirect = Boolean(primaryFocusId && (edge.source.id === primaryFocusId || edge.target.id === primaryFocusId));
              const isPathEdge = highlightedNodeIds.size > 0 && highlightedNodeIds.has(edge.source.id) && highlightedNodeIds.has(edge.target.id);
              const bothFocused = hasFocus && activeFocusSet.has(edge.source.id) && activeFocusSet.has(edge.target.id);
              const emphasized = isDirect || isPathEdge;
              const sameComm = edge.source.community === edge.target.community;
              const strokeColor = emphasized
                ? '#005082'
                : edge.layer === 'citation'
                  ? '#546e7d'
                  : sameComm
                    ? communityColor(edge.source.community)
                    : '#8fa0ab';

              return (
                <path
                  key={edge.key}
                  d={d}
                  fill="none"
                  stroke={strokeColor}
                  strokeWidth={emphasized ? 2 : edge.layer === 'citation' ? 1.35 : 1.05}
                  strokeOpacity={emphasized ? 0.85 : hasFocus ? (bothFocused ? 0.45 : 0.08) : (sameComm ? 0.34 : 0.18)}
                  strokeDasharray={edge.confidence !== 'EXTRACTED' ? '4 3.5' : undefined}
                  strokeLinecap="round"
                />
              );
            })}
          </g>

          {/* 3. Nodes */}
          <g className="research-nodes">
            {orderedNodes.map(node => {
              const isSelected = node.id === selectedNodeId;
              const isHovered = node.id === hoveredNodeId;
              const isHighlighted = highlightedNodeIds.has(node.id);
              const isFaded = hasFocus && !activeFocusSet.has(node.id);
              const color = communityColor(node.community);
              const showConceptLabel = isSelected || isHovered || isHighlighted || camera.scale >= 0.68 || node.degree >= 5;

              return (
                <g
                  key={node.id}
                  data-node-id={node.id}
                  transform={`translate(${node.x}, ${node.y})`}
                  className={`research-node${isSelected ? ' selected' : ''}${isFaded ? ' faded' : ''}`}
                  tabIndex={0}
                  role="button"
                  aria-label={`${node.fullLabel} (${node.kind})`}
                  onMouseEnter={() => setHoveredNodeId(node.id)}
                  onMouseLeave={() => setHoveredNodeId(prev => (prev === node.id ? null : prev))}
                  onClick={event => {
                    event.stopPropagation();
                    if (suppressClickRef.current) return;
                    onSelectNode(node.id);
                  }}
                  onKeyDown={event => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      onSelectNode(node.id);
                    }
                  }}
                >
                  {node.kind === 'paper' ? (
                    <>
                      {(isSelected || isHovered || isHighlighted) && (
                        <rect
                          x={-node.pillWidth / 2 - 4}
                          y={-17}
                          width={node.pillWidth + 8}
                          height={34}
                          rx={17}
                          fill="none"
                          stroke={isSelected ? '#005082' : color}
                          strokeOpacity={0.28}
                          strokeWidth={3}
                        />
                      )}
                      <rect
                        x={-node.pillWidth / 2}
                        y={-13}
                        width={node.pillWidth}
                        height={26}
                        rx={13}
                        fill={isSelected ? '#f0f7fb' : '#ffffff'}
                        stroke={isSelected ? '#005082' : isHovered || isHighlighted ? color : '#c9d7de'}
                        strokeWidth={isSelected ? 1.8 : 1.25}
                        filter={`url(#${shadowId})`}
                      />
                      <circle
                        cx={-node.pillWidth / 2 + 12}
                        cy={0}
                        r={4}
                        fill={color}
                      />
                      <text
                        x={6}
                        y={3.8}
                        textAnchor="middle"
                        className="research-paper-pill-text"
                      >
                        {node.label}
                      </text>
                    </>
                  ) : node.kind === 'benchmark' ? (
                    <>
                      {(isSelected || isHovered || isHighlighted) && (
                        <rect
                          x={-node.radius - 3.5}
                          y={-node.radius - 3.5}
                          width={(node.radius + 3.5) * 2}
                          height={(node.radius + 3.5) * 2}
                          rx={4}
                          transform="rotate(45)"
                          fill="none"
                          stroke={isSelected ? '#005082' : color}
                          strokeOpacity={0.32}
                          strokeWidth={2.5}
                        />
                      )}
                      <rect
                        x={-node.radius * 0.88}
                        y={-node.radius * 0.88}
                        width={node.radius * 1.76}
                        height={node.radius * 1.76}
                        rx={3}
                        transform="rotate(45)"
                        fill={color}
                        stroke="#ffffff"
                        strokeWidth={1.8}
                        filter={`url(#${shadowId})`}
                      />
                      {showConceptLabel && (
                        <text
                          className="research-node-label"
                          y={node.radius + 14}
                          textAnchor="middle"
                          fontSize={Math.max(10, Math.min(12, 11 / Math.sqrt(Math.max(0.55, camera.scale))))}
                        >
                          {node.label}
                        </text>
                      )}
                    </>
                  ) : (
                    <>
                      {(isSelected || isHovered || isHighlighted) && (
                        <circle
                          r={node.radius + 4.5}
                          fill={color}
                          fillOpacity={0.14}
                          stroke={isSelected ? '#005082' : color}
                          strokeOpacity={0.45}
                          strokeWidth={1.6}
                        />
                      )}
                      <circle
                        r={node.radius}
                        fill={color}
                        fillOpacity={isSelected || isHovered || isHighlighted ? 1 : 0.88}
                        stroke="#ffffff"
                        strokeWidth={1.8}
                        filter={`url(#${shadowId})`}
                      />
                      {showConceptLabel && (
                        <text
                          className="research-node-label"
                          y={node.radius + 13}
                          textAnchor="middle"
                          fontSize={Math.max(9.5, Math.min(12, 10.8 / Math.sqrt(Math.max(0.55, camera.scale))))}
                        >
                          {node.label}
                        </text>
                      )}
                    </>
                  )}
                </g>
              );
            })}
          </g>

          {/* 4. Subtle edge relation pills ONLY on hovered / selected edges */}
          {primaryFocusId && (
            <g className="research-edge-labels" aria-hidden="true">
              {edgeCurves
                .filter(({ edge }) => edge.source.id === primaryFocusId || edge.target.id === primaryFocusId)
                .slice(0, 8)
                .map(({ edge, midX, midY }) => {
                  const text = formatRelation(edge.relation);
                  const w = Math.max(42, text.length * 5.6 + 12);
                  return (
                    <g key={`lbl-${edge.key}`} transform={`translate(${midX}, ${midY})`}>
                      <rect
                        x={-w / 2}
                        y={-8.5}
                        width={w}
                        height={17}
                        rx={8.5}
                        fill="#ffffff"
                        fillOpacity={0.95}
                        stroke="#c5d6e0"
                        strokeWidth={0.9}
                      />
                      <text y={3} textAnchor="middle" className="research-edge-pill-text">
                        {text}
                      </text>
                    </g>
                  );
                })}
            </g>
          )}
        </g>
      </svg>

      <div className="research-legend" aria-hidden="true">
        <span className="research-legend-item">
          <svg width="18" height="12"><rect x="1" y="1" width="16" height="10" rx="5" fill="#fff" stroke="#7c96a4" strokeWidth="1.2" /><circle cx="5.5" cy="6" r="2" fill="#1b6593" /></svg>
          Paper
        </span>
        <span className="research-legend-item">
          <svg width="12" height="12"><circle cx="6" cy="6" r="4.5" fill="#1f827c" stroke="#fff" strokeWidth="1" /></svg>
          Concept
        </span>
        <span className="research-legend-item">
          <svg width="12" height="12"><rect x="3" y="3" width="6" height="6" rx="1" transform="rotate(45 6 6)" fill="#843b62" /></svg>
          Benchmark
        </span>
        <span className="research-legend-item">
          <svg width="18" height="8"><line x1="0" y1="4" x2="18" y2="4" stroke="#546e7d" strokeWidth="1.4" /></svg>
          Direct
        </span>
        <span className="research-legend-item">
          <svg width="18" height="8"><line x1="0" y1="4" x2="18" y2="4" stroke="#8fa0ab" strokeWidth="1.4" strokeDasharray="3 2.5" /></svg>
          Inferred
        </span>
      </div>

      <div className="research-zoom-controls">
        <button type="button" aria-label="Zoom in" onClick={() => zoomBy(1.24)}><Plus size={15} /></button>
        <button type="button" aria-label="Zoom out" onClick={() => zoomBy(0.8)}><Minus size={15} /></button>
        <button type="button" aria-label="Fit graph to view" onClick={() => setCamera(fitCamera(layout.nodes, size))}><Maximize2 size={14} /></button>
      </div>
    </div>
  );
}
