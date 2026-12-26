/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import { type Ancestor, GraphRowRenderer, NodeLine } from 'renderdag-ts';
import { match } from 'ts-pattern';
import type { JjLogEntry } from '../../jj-types';
import { getColor } from '../themes.generated';
import type { GraphEdge, GraphLayout, GraphNode, GraphPoint, GraphRow } from './graph-model';
import { isElisionRow } from './graph-model';

function cleanupPoints(points: GraphPoint[]): GraphPoint[] {
    if (points.length <= 2) {
        return points;
    }
    const result: GraphPoint[] = [points[0]];
    for (let i = 1; i < points.length - 1; i++) {
        const prev = result[result.length - 1];
        const curr = points[i];
        const next = points[i + 1];

        const isCollinear = (prev.x === curr.x && curr.x === next.x) || (prev.y === curr.y && curr.y === next.y);

        if (!isCollinear) {
            result.push(curr);
        }
    }
    result.push(points[points.length - 1]);
    return result;
}

interface ActiveEdge {
    edge: GraphEdge;
    targetChangeId: string;
    currentLane: number;
    maxLane: number;
}

export const BRIDGE_ELISION_PREFIX = 'elided-bridge:';
export const TERMINAL_ELISION_PREFIX = 'elided-terminal:';

function commitHasUnresolvedParents(commit: JjLogEntry): boolean {
    return (
        commit.has_unresolved_parents ??
        (commit.nearest_visible_ancestors !== undefined &&
            commit.nearest_visible_ancestors.length === 0 &&
            commit.parents.length > 0)
    );
}

function getBridgeElisionId(sourceCommitId: string, targetId: string): string {
    return `${BRIDGE_ELISION_PREFIX}${sourceCommitId}:${targetId}`;
}

function getTerminalElisionId(sourceCommitId: string): string {
    return `${TERMINAL_ELISION_PREFIX}${sourceCommitId}`;
}

function isElidedNodeId(nodeId: string): boolean {
    return nodeId.startsWith(BRIDGE_ELISION_PREFIX) || nodeId.startsWith(TERMINAL_ELISION_PREFIX);
}

interface ResolvedCommitParents {
    bridgeTargets: string[];
    resolvedParents: string[];
    hasUnresolved: boolean;
}

function resolveCommitGraphParents(commit: JjLogEntry): ResolvedCommitParents {
    const parentChangeIds = commit.parents.map((p) => p.change_id);
    const parents = commit.nearest_visible_ancestors ?? parentChangeIds;
    const directParents = new Set(parentChangeIds);
    const bridgeTargets: string[] = [];
    const seenBridges = new Set<string>();
    const seenParents = new Set<string>();
    const resolvedParents: string[] = [];

    for (const p of parents) {
        if (!directParents.has(p)) {
            if (!seenBridges.has(p)) {
                seenBridges.add(p);
                bridgeTargets.push(p);
            }
            const bridgeId = getBridgeElisionId(commit.commit_id, p);
            if (!seenParents.has(bridgeId)) {
                seenParents.add(bridgeId);
                resolvedParents.push(bridgeId);
            }
            continue;
        }
        if (!seenParents.has(p)) {
            seenParents.add(p);
            resolvedParents.push(p);
        }
    }

    const hasUnresolved = commitHasUnresolvedParents(commit);
    if (hasUnresolved) {
        resolvedParents.push(getTerminalElisionId(commit.commit_id));
    }

    return { bridgeTargets, resolvedParents, hasUnresolved };
}

/**
 * Computes the graph layout using renderdag-ts.
 * We use a single coordinate system where each commit i spans one row with fractional links:
 * - nodeY = i (Node placement row)
 * - linkY = i + 0.5 (Link/Transition row)
 */
export function computeGraphLayout(commits: JjLogEntry[], themeName: string = 'default'): GraphLayout {
    const headLog = commits.find((l) => l.is_current_working_copy);
    const headId = headLog ? headLog.change_id : '';

    const displayRows: GraphRow[] = [];
    const commitParentsByCommitId = new Map<string, ResolvedCommitParents>();

    commits.forEach((commit) => {
        displayRows.push(commit);

        const meta = resolveCommitGraphParents(commit);
        commitParentsByCommitId.set(commit.commit_id, meta);
        meta.bridgeTargets.forEach((targetId) => {
            displayRows.push({
                type: 'elision',
                kind: 'bridge',
                id: getBridgeElisionId(commit.commit_id, targetId),
                sourceCommitId: commit.commit_id,
                targetId,
            });
        });
        if (meta.hasUnresolved) {
            displayRows.push({
                type: 'elision',
                kind: 'terminal',
                id: getTerminalElisionId(commit.commit_id),
                sourceCommitId: commit.commit_id,
            });
        }
    });

    const renderer = new GraphRowRenderer<string>();

    const nodes: GraphNode[] = [];
    const edges: GraphEdge[] = [];
    const terminations: { x: number; y: number }[] = [];
    let activeEdges: ActiveEdge[] = [];
    let maxColumns = 0;

    displayRows.forEach((row, rowIndex) => {
        const nodeY = rowIndex;
        const linkY = rowIndex + 0.5;

        const { changeId, renderParents, glyph, message, actualParents } = match(row)
            .with({ type: 'elision', kind: 'bridge' }, (elision) => ({
                changeId: elision.id,
                renderParents: [{ type: 'Parent', id: elision.targetId }] as Ancestor<string>[],
                glyph: '',
                message: '',
                actualParents: [elision.targetId],
            }))
            .with({ type: 'elision', kind: 'terminal' }, (elision) => ({
                changeId: elision.id,
                renderParents: [] as Ancestor<string>[],
                glyph: '',
                message: '',
                actualParents: [] as string[],
            }))
            .otherwise((commit) => {
                const meta = commitParentsByCommitId.get(commit.commit_id) ?? resolveCommitGraphParents(commit);
                const renderParents = meta.resolvedParents.map((id) => ({
                    type: 'Parent',
                    id,
                })) as Ancestor<string>[];

                return {
                    changeId: commit.change_id,
                    renderParents,
                    glyph: commit.change_id === headId ? '@' : '○',
                    message: commit.description || '',
                    actualParents: meta.resolvedParents,
                };
            });

        const rowData = renderer.nextRow(changeId, renderParents, glyph, message);
        maxColumns = Math.max(maxColumns, renderer.activeColumns ? renderer.activeColumns.length : 0);

        // 1. Determine current node position
        const nodeLane = rowData.nodeLine.indexOf(NodeLine.Node);
        if (nodeLane === -1) {
            return;
        }

        if (isElisionRow(row)) {
            if (row.kind === 'terminal') {
                row.hasParallelLanes = activeEdges.some((ae) => ae.targetChangeId !== changeId);
            }
            terminations.push({ x: nodeLane, y: nodeY });
        }

        const nodeColor = getColor(nodeLane, themeName);
        if (!isElisionRow(row)) {
            nodes.push({
                commitId: row.commit_id,
                changeId: row.change_id,
                x: nodeLane,
                y: nodeY,
                color: nodeColor,
                isCurrentWorkingCopy: !!row.is_current_working_copy,
                workingCopies: row.working_copies,
                conflict: row.conflict,
                isEmpty: row.is_empty,
                isImmutable: row.is_immutable,
                isRoot: row.is_root,
                isHidden: row.is_hidden,
            });
        }

        // 2. Process vertical segments through the node row (nodeY)
        activeEdges.forEach((ae) => {
            ae.edge.points.push({ type: 'node', x: ae.currentLane, y: nodeY });
        });

        // 3. Terminate edges that reached this node or retarget bridge elisions
        if (isElisionRow(row) && row.kind === 'bridge') {
            activeEdges.forEach((ae) => {
                if (ae.targetChangeId === changeId) {
                    ae.targetChangeId = row.targetId;
                    ae.edge.isElided = true;
                    if (ae.currentLane !== nodeLane) {
                        ae.edge.points.push({ type: 'node', x: nodeLane, y: nodeY });
                        ae.currentLane = nodeLane;
                    }
                }
            });
        } else {
            const markElided = isElisionRow(row);
            activeEdges = activeEdges.filter((ae) => {
                if (ae.targetChangeId === changeId) {
                    if (markElided) {
                        ae.edge.isElided = true;
                    }
                    if (ae.currentLane !== nodeLane) {
                        ae.edge.points.push({ type: 'node', x: nodeLane, y: nodeY });
                        ae.maxLane = Math.max(ae.maxLane, nodeLane);
                        ae.edge.color = getColor(ae.maxLane, themeName);
                    }
                    edges.push(ae.edge);
                    return false;
                }
                return true;
            });
        }

        // 4. Process horizontal segments and transitions in the link row (linkY)
        const nextActiveColumns = renderer.activeColumns;

        activeEdges.forEach((ae) => {
            const nextLane = nextActiveColumns.findIndex(
                (col) =>
                    (col.type === 'Parent' || col.type === 'Ancestor' || col.type === 'Reserved') &&
                    col.id === ae.targetChangeId,
            );

            if (nextLane !== -1) {
                if (nextLane !== ae.currentLane) {
                    ae.edge.points.push({ type: 'link', x: ae.currentLane, y: linkY });
                    ae.edge.points.push({ type: 'link', x: nextLane, y: linkY });
                    ae.currentLane = nextLane;
                    ae.maxLane = Math.max(ae.maxLane, nextLane);
                    ae.edge.color = getColor(ae.maxLane, themeName);
                } else {
                    ae.edge.points.push({ type: 'link', x: ae.currentLane, y: linkY });
                }
            }
        });

        // 5. Spawn new edges for parents (only for real commits!)
        if (!isElisionRow(row)) {
            actualParents.forEach((pId) => {
                const pLane = nextActiveColumns.findIndex(
                    (col) =>
                        (col.type === 'Parent' || col.type === 'Ancestor' || col.type === 'Reserved') && col.id === pId,
                );

                if (pLane !== -1) {
                    const maxLane = Math.max(nodeLane, pLane);
                    const color = getColor(maxLane, themeName);

                    const newEdge: GraphEdge = {
                        id: `${changeId}->${pId}`,
                        type: 'parent',
                        color,
                        isElided: isElidedNodeId(pId),
                        points: [
                            { type: 'node', x: nodeLane, y: nodeY },
                            { type: 'link', x: nodeLane, y: linkY },
                            { type: 'link', x: pLane, y: linkY },
                        ],
                    };

                    activeEdges.push({
                        edge: newEdge,
                        targetChangeId: pId,
                        currentLane: pLane,
                        maxLane,
                    });
                }
            });
        }
    });

    // Terminate remaining active edges (history continues below)
    activeEdges.forEach((ae) => {
        ae.edge.points.push({ type: 'node', x: ae.currentLane, y: displayRows.length });
        ae.maxLane = Math.max(ae.maxLane, ae.currentLane);
        ae.edge.color = getColor(ae.maxLane, themeName);
        edges.push(ae.edge);
    });

    const cleanedEdges = edges.map((e) => ({
        ...e,
        points: cleanupPoints(e.points),
    }));

    const width = Math.max(
        maxColumns,
        nodes.reduce((max, n) => Math.max(max, n ? n.x + 1 : 0), 0),
    );

    return {
        nodes,
        edges: cleanedEdges,
        terminations,
        width,
        height: displayRows.length, // Total layout rows
        rows: displayRows,
    };
}
