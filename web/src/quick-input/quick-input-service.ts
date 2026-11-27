/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { t } from '../../../src/core/l10n';
import type { InputBoxOptions, QuickInputSession, QuickPickItem, QuickPickOptions } from './quick-input-types';

export interface CommandPaletteEntry {
    id: string;
    title: string;
    category?: string;
    iconClass?: string;
}

export class QuickInputService {
    private currentSession: QuickInputSession | null = null;
    private nextSessionId = 1;
    private readonly listeners: Set<(session: QuickInputSession | null) => void> = new Set();

    private buildPickItems<
        T extends {
            id?: string;
            label: string;
            value?: unknown;
            description?: string;
            detail?: string;
            iconClass?: string;
            filterText?: string;
            alwaysShow?: boolean;
        },
    >(items: T[]): QuickPickItem[] {
        return items.map((item, index) => ({
            id: item.id ?? String(item.value ?? item.label ?? index),
            label: item.label,
            description: item.description,
            detail: item.detail,
            iconClass: item.iconClass,
            filterText: item.filterText,
            alwaysShow: item.alwaysShow,
            value: item,
        }));
    }

    public get activeSession(): QuickInputSession | null {
        return this.currentSession;
    }

    public onDidChangeSession(listener: (session: QuickInputSession | null) => void): { dispose: () => void } {
        this.listeners.add(listener);
        return {
            dispose: () => {
                this.listeners.delete(listener);
            },
        };
    }

    private notifyListeners(): void {
        for (const listener of this.listeners) {
            listener(this.currentSession);
        }
    }

    public async showInputBox(options?: InputBoxOptions): Promise<string | undefined> {
        this.cancel();
        const sessionId = this.nextSessionId++;

        return new Promise<string | undefined>((resolve) => {
            this.currentSession = {
                sessionId,
                type: 'input-box',
                options: options || {},
                resolve,
            };
            this.notifyListeners();
        });
    }

    public async showQuickPick<
        T extends {
            id?: string;
            label: string;
            value?: unknown;
            description?: string;
            detail?: string;
            iconClass?: string;
            filterText?: string;
            alwaysShow?: boolean;
        },
    >(
        items: T[],
        options?: {
            title?: string;
            placeHolder?: string;
            matchOnDescription?: boolean;
            matchOnDetail?: boolean;
            preserveOrder?: boolean;
            acceptCustomValue?: boolean;
            activeItem?: T;
            onDidChangeActive?: (items: readonly T[]) => void;
            onDidChangeValue?: (value: string) => void;
        },
    ): Promise<T | undefined> {
        this.cancel();
        const sessionId = this.nextSessionId++;

        const pickItems = this.buildPickItems(items);

        let activePickItem: QuickPickItem | undefined;
        if (options?.activeItem) {
            const optActive = options.activeItem;
            activePickItem = pickItems.find((it) => {
                if (it.value === optActive) {
                    return true;
                }
                const candidateId =
                    typeof optActive === 'object' && optActive !== null && 'id' in optActive
                        ? (optActive as { id: unknown }).id
                        : undefined;
                return candidateId !== undefined && it.id === String(candidateId);
            });
        }

        return new Promise<T | undefined>((resolve) => {
            const pickOptions: QuickPickOptions = {
                title: options?.title,
                placeHolder: options?.placeHolder,
                items: pickItems,
                matchOnDescription: options?.matchOnDescription,
                matchOnDetail: options?.matchOnDetail,
                preserveOrder: options?.preserveOrder,
                acceptCustomValue: options?.acceptCustomValue,
                activeItem: activePickItem,
                onDidChangeActive: options?.onDidChangeActive
                    ? (activeItems) => {
                          const originalItems = activeItems.map((it) => it.value as T);
                          options.onDidChangeActive?.(originalItems);
                      }
                    : undefined,
                onDidChangeValue: options?.onDidChangeValue,
            };

            this.currentSession = {
                sessionId,
                type: 'quick-pick',
                options: pickOptions,
                resolve: (selected) => {
                    if (!selected) {
                        resolve(undefined);
                        return;
                    }
                    const isCustomEntry =
                        Boolean(selected.isCustom) ||
                        (Boolean(options?.acceptCustomValue) && typeof selected.value === 'string');
                    if (isCustomEntry) {
                        if (!options?.acceptCustomValue) {
                            resolve(undefined);
                            return;
                        }
                        const rawCustom =
                            typeof selected.value === 'string' ? selected.value.trim() : selected.label.trim();
                        if (rawCustom.length === 0) {
                            resolve(undefined);
                            return;
                        }
                        const customItem = Object.assign({} as T, {
                            label: rawCustom,
                            value: rawCustom,
                            detail: rawCustom,
                            customValue: rawCustom,
                        });
                        resolve(customItem);
                        return;
                    }
                    if (selected.value !== undefined) {
                        resolve(selected.value as T);
                        return;
                    }
                    const matched = items.find((it) => it.label === selected.label);
                    resolve(matched);
                },
            };
            this.notifyListeners();
        });
    }

    public updateQuickPickItems<
        T extends {
            id?: string;
            label: string;
            value?: unknown;
            description?: string;
            detail?: string;
            iconClass?: string;
            filterText?: string;
            alwaysShow?: boolean;
        },
    >(items: T[]): void {
        if (!this.currentSession || this.currentSession.type !== 'quick-pick') {
            return;
        }
        const pickItems = this.buildPickItems(items);
        this.currentSession = {
            ...this.currentSession,
            options: {
                ...this.currentSession.options,
                items: pickItems,
            },
        };
        this.notifyListeners();
    }

    public async showMultiQuickPick<
        T extends { label: string; value?: unknown; description?: string; detail?: string; iconClass?: string },
    >(items: T[], options?: { title?: string; placeHolder?: string }): Promise<T[] | undefined> {
        this.cancel();
        const sessionId = this.nextSessionId++;

        const pickItems: QuickPickItem<T>[] = items.map((item, index) => ({
            id: String(item.value ?? item.label ?? index),
            label: item.label,
            description: item.description,
            detail: item.detail,
            iconClass: item.iconClass,
            value: item,
        }));

        return new Promise<T[] | undefined>((resolve) => {
            const pickOptions: QuickPickOptions = {
                title: options?.title,
                placeHolder: options?.placeHolder,
                items: pickItems,
                canSelectMany: true,
            };

            this.currentSession = {
                sessionId,
                type: 'multi-quick-pick',
                options: pickOptions,
                resolve: (selectedList) => {
                    if (!selectedList) {
                        resolve(undefined);
                        return;
                    }
                    const mapped: T[] = [];
                    for (const item of selectedList) {
                        if (item.value !== undefined) {
                            mapped.push(item.value as T);
                        } else {
                            const matched = items.find((it) => it.label === item.label);
                            if (matched) {
                                mapped.push(matched);
                            }
                        }
                    }
                    resolve(mapped);
                },
            };
            this.notifyListeners();
        });
    }

    public async openCommandPalette(
        commands: CommandPaletteEntry[],
        onExecute: (commandId: string) => Promise<unknown> | unknown,
    ): Promise<void> {
        const getDisplayLabel = (cmd: CommandPaletteEntry): string => {
            const cleanTitle = cmd.title.replace(/^jj\s*view:\s*/i, '');
            const isJjViewCategory =
                !cmd.category ||
                cmd.category.trim().toLowerCase() === 'jj view' ||
                cmd.category.trim().toLowerCase() === 'jj-view';
            return isJjViewCategory ? cleanTitle : `${cmd.category}: ${cleanTitle}`;
        };

        const sorted = [...commands].sort((a, b) => {
            return getDisplayLabel(a).localeCompare(getDisplayLabel(b));
        });

        const items: QuickPickItem<string>[] = sorted.map((cmd) => {
            return {
                id: cmd.id,
                label: getDisplayLabel(cmd),
                iconClass: cmd.iconClass,
                value: cmd.id,
            };
        });

        const selected = await this.showQuickPick(items, {
            title: t('Command Palette'),
            placeHolder: t('Type the name of a command to run...'),
        });

        if (!selected) {
            return;
        }

        try {
            await onExecute(selected.id);
        } catch (err) {
            console.error('[CommandPalette] Execution failed for command:', selected.id, err);
        }
    }

    public accept(value: unknown): void {
        const session = this.currentSession;
        if (!session) {
            return;
        }
        this.currentSession = null;
        this.notifyListeners();

        if (session.type === 'input-box') {
            session.resolve(typeof value === 'string' ? value : undefined);
            return;
        }

        if (session.type === 'quick-pick') {
            session.resolve(value && typeof value === 'object' ? (value as QuickPickItem) : undefined);
            return;
        }

        if (session.type === 'multi-quick-pick') {
            session.resolve(Array.isArray(value) ? (value as QuickPickItem[]) : undefined);
            return;
        }
    }

    public acceptCustomValue(customText: string): void {
        const session = this.currentSession;
        if (!session || session.type !== 'quick-pick' || !session.options.acceptCustomValue) {
            return;
        }
        const trimmed = customText.trim();
        this.currentSession = null;
        this.notifyListeners();
        if (trimmed.length === 0) {
            session.resolve(undefined);
            return;
        }
        session.resolve({ id: trimmed, label: trimmed, value: trimmed, isCustom: true });
    }

    public cancel(): void {
        const session = this.currentSession;
        if (!session) {
            return;
        }
        this.currentSession = null;
        this.notifyListeners();

        if (session.type === 'input-box') {
            session.resolve(undefined);
            return;
        }
        if (session.type === 'quick-pick') {
            session.resolve(undefined);
            return;
        }
        if (session.type === 'multi-quick-pick') {
            session.resolve(undefined);
            return;
        }
    }
}
