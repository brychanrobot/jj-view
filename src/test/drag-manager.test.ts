// @vitest-environment happy-dom
/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { type DragItem, DragManager } from '../core/webview/log/drag-manager.svelte';

function createCommitItem(changeId: string): DragItem {
    return {
        type: 'commit',
        changeId,
        description: `commit ${changeId}`,
        change_id_shortest: changeId.slice(0, 2),
        descendantCount: 0,
    };
}

function dispatchPointerEvent(
    target: EventTarget,
    type: 'pointerdown' | 'pointermove' | 'pointerup' | 'pointercancel',
    init: { clientX: number; clientY: number; button?: number; shiftKey?: boolean },
): void {
    const event = new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        clientX: init.clientX,
        clientY: init.clientY,
        button: init.button ?? 0,
        shiftKey: init.shiftKey ?? false,
    });
    target.dispatchEvent(event);
}

describe('DragManager', () => {
    const originalElementFromPointDesc = Object.getOwnPropertyDescriptor(document, 'elementFromPoint');

    afterEach(() => {
        if (originalElementFromPointDesc) {
            Object.defineProperty(document, 'elementFromPoint', originalElementFromPointDesc);
        } else {
            Reflect.deleteProperty(document, 'elementFromPoint');
        }
        document.body.innerHTML = '';
    });

    it('cleans up stale listeners from an interrupted drag before starting a new drag', () => {
        const onDrop = vi.fn();
        const dragManager = new DragManager(onDrop);

        const sourceA = document.createElement('div');
        const sourceB = document.createElement('div');
        const target = document.createElement('div');
        document.body.append(sourceA, sourceB, target);

        const actionA = dragManager.draggable(sourceA, () => createCommitItem('commit-a'));
        const actionB = dragManager.draggable(sourceB, () => createCommitItem('commit-b'));
        const dropAction = dragManager.droppable(target, () => 'target-commit');

        Object.defineProperty(document, 'elementFromPoint', {
            configurable: true,
            value: () => target,
        });

        try {
            // Start drag on A without finishing with pointerup/pointercancel
            dispatchPointerEvent(sourceA, 'pointerdown', { clientX: 10, clientY: 10 });
            dispatchPointerEvent(window, 'pointermove', { clientX: 10, clientY: 30 });
            expect(dragManager.activeDragItem).toMatchObject({ type: 'commit', changeId: 'commit-a' });

            // Start a second drag on B — prior listeners from A must be cleaned up
            dispatchPointerEvent(sourceB, 'pointerdown', { clientX: 10, clientY: 40 });
            expect(dragManager.activeDragItem).toBeNull();
            expect(dragManager.activeDropTarget).toBeNull();

            dispatchPointerEvent(window, 'pointermove', { clientX: 10, clientY: 60 });
            expect(dragManager.activeDragItem).toMatchObject({ type: 'commit', changeId: 'commit-b' });
            expect(dragManager.activeDropTarget).toEqual({ type: 'commit', changeId: 'target-commit' });

            dispatchPointerEvent(window, 'pointerup', { clientX: 10, clientY: 60 });
            expect(onDrop).toHaveBeenCalledTimes(1);
            expect(onDrop).toHaveBeenCalledWith(
                expect.objectContaining({ type: 'commit', changeId: 'commit-b' }),
                { type: 'commit', changeId: 'target-commit' },
                expect.objectContaining({ id: 'rebase-branch' }),
            );
        } finally {
            actionA.destroy();
            actionB.destroy();
            dropAction.destroy();
        }
    });
});
