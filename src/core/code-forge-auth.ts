/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { LoggerChannel } from '../utils/output-channel';
import type { AuthManageItem } from './code-forge-provider';
import { type Disposable, type Event, EventEmitter } from './host/events';
import type { HostEnvironment, HostHttpAuth, HostSecrets } from './host/host-environment';
import { t } from './l10n';

/**
 * A credential a forge provider passes to `host.http.fetch` as `auth`. Tokens
 * from environment variables or OAuth sessions are carried as bearer tokens;
 * stored PATs are referenced by their secret key and attached by the host, so
 * the PAT itself never has to be read back out of the credential store.
 */
export type AuthCredential = Extract<HostHttpAuth, { kind: 'bearer' | 'secret' }>;

export interface ExtensionInstaller {
    extensionId: string;
    extensionName: string;
    providerName: string;
}

export type AuthResult =
    | { status: 'success'; credential: AuthCredential }
    | { status: 'cancelled' }
    | { status: 'failure'; error: unknown };

export interface AlternativeChoice {
    label: string;
    /**
     * Executes the alternative choice action.
     * Should return an AuthResult indicating success, cancellation, or failure.
     */
    execute: () => Promise<AuthResult>;
}

export class CodeForgeAuthManager implements Disposable {
    private promptedThisSession = new Set<string>();
    private unavailableProviders = new Set<string>();
    private registeredProviderIds = new Set<string>();
    private providerExtensions = new Map<string, ExtensionInstaller>();
    private trackedSecretKeys = new Set<string>();

    private readonly _onDidAuthenticate = new EventEmitter<string>();
    public readonly onDidAuthenticate: Event<string> = this._onDidAuthenticate.event;

    constructor(
        private readonly host: HostEnvironment,
        private readonly outputChannel?: LoggerChannel,
    ) {}

    public dispose(): void {
        this._onDidAuthenticate.dispose();
    }

    public registerProvider(providerId: string, extensionInstaller?: ExtensionInstaller): void {
        this.registeredProviderIds.add(providerId);
        if (extensionInstaller) {
            this.providerExtensions.set(providerId, extensionInstaller);
        }
    }

    private isExtensionMissing(providerId: string, extensionInstaller?: ExtensionInstaller): boolean {
        const installer = extensionInstaller ?? this.providerExtensions.get(providerId);
        return !!(installer && this.host.extensions && !this.host.extensions.hasExtension(installer.extensionId));
    }

    public get secrets(): HostSecrets {
        return this.host.secrets;
    }

    public async isAuthSkipped(providerId: string): Promise<boolean> {
        this.registerProvider(providerId);
        return this.host.storage.get<boolean>(`jj-view.auth.skipped.${providerId}`, false);
    }

    public async setAuthSkipped(providerId: string, skipped: boolean): Promise<void> {
        this.registerProvider(providerId);
        await this.host.storage.update(`jj-view.auth.skipped.${providerId}`, skipped);
        if (!skipped) {
            this.promptedThisSession.delete(providerId);
        }
        this.outputChannel?.info(`[CodeForgeAuthManager] Auth skipped state for '${providerId}' set to: ${skipped}`);
    }

    public hasPromptedThisSession(providerId: string): boolean {
        this.registerProvider(providerId);
        return this.promptedThisSession.has(providerId);
    }

    public markPromptedThisSession(providerId: string): void {
        this.registerProvider(providerId);
        this.promptedThisSession.add(providerId);
    }

    public isProviderUnavailable(providerId: string): boolean {
        this.registerProvider(providerId);
        return this.unavailableProviders.has(providerId);
    }

    public setProviderUnavailable(providerId: string, unavailable: boolean): void {
        this.registerProvider(providerId);
        if (unavailable) {
            this.unavailableProviders.add(providerId);
        } else {
            this.unavailableProviders.delete(providerId);
        }
    }

    public registerSecretKey(key: string): void {
        this.trackedSecretKeys.add(key);
    }

    public async clearTrackedSecrets(): Promise<void> {
        for (const key of this.trackedSecretKeys) {
            try {
                await this.secrets.delete(key);
            } catch {}
        }
        this.trackedSecretKeys.clear();
    }

    public async resetAllChoices(): Promise<void> {
        this.promptedThisSession.clear();
        this.unavailableProviders.clear();
        const promises = Array.from(this.registeredProviderIds).map((id) => this.setAuthSkipped(id, false));
        await Promise.all(promises);
        this.outputChannel?.info(`[CodeForgeAuthManager] Reset all authentication choices.`);
    }

    /**
     * Checks whether an active OAuth session exists for the given provider.
     * Uses a short timeout (2000ms) so callers stay responsive (e.g., UI menus).
     * Also updates the `isProviderUnavailable` cache so subsequent calls are instant.
     */
    private isProviderUnavailableError(e: unknown): boolean {
        const errorStr = String(e);
        return errorStr.includes('not registered') || errorStr.includes('No authentication provider');
    }

    public async hasOAuthSession(
        providerId: string,
        scopes: string[],
        options?: { extensionInstaller?: ExtensionInstaller; oauthProviderId?: string },
    ): Promise<boolean> {
        if (this.host.auth.supportsOAuth === false || this.isProviderUnavailable(providerId)) {
            return false;
        }
        if (this.isExtensionMissing(providerId, options?.extensionInstaller)) {
            this.setProviderUnavailable(providerId, true);
            return false;
        }
        const oauthProviderId = options?.oauthProviderId ?? providerId;
        try {
            const session = await this.withTimeout(
                this.host.auth.getSession(oauthProviderId, scopes, { silent: true }),
                2000,
                `${providerId} session check timed out`,
            );
            this.setProviderUnavailable(providerId, false);
            return !!session;
        } catch (e) {
            if (this.isProviderUnavailableError(e)) {
                this.setProviderUnavailable(providerId, true);
            }
            return false;
        }
    }

    private async withTimeout<T>(promise: Promise<T>, timeoutMs: number, rejectReason: string): Promise<T> {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeoutPromise = new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(rejectReason)), timeoutMs);
        });
        // Attach a no-op catch handler to prevent unhandled promise rejections if
        // the timeout triggers first and the caller's promise rejects in the background.
        promise.catch(() => {});
        try {
            return await Promise.race([promise, timeoutPromise]);
        } finally {
            if (timer) {
                clearTimeout(timer);
            }
        }
    }

    public async getSessionCredential(
        providerId: string,
        options: {
            scopes: string[];
            envTokenKey: string;
            secretTokenKey?: string;
            promptMessage: string;
            signInLabel?: string;
            prompt?: boolean;
            alternativeChoice?: AlternativeChoice;
            shouldSkipPrompt?: () => boolean;
            extensionInstaller?: ExtensionInstaller;
            oauthProviderId?: string;
            disableOAuth?: boolean;
            displayName?: string;
        },
    ): Promise<AuthCredential | undefined> {
        this.registerProvider(providerId, options.extensionInstaller);

        // 1. Check environment variables
        const envToken = typeof process !== 'undefined' ? process.env?.[options.envTokenKey] : undefined;
        if (envToken) {
            return { kind: 'bearer', token: envToken };
        }

        // 2. Check for a stored PAT. Only its presence is read; the host
        // attaches the value when the request is made.
        if (options.secretTokenKey) {
            this.trackedSecretKeys.add(options.secretTokenKey);
            try {
                if (await this.secrets.has(options.secretTokenKey)) {
                    return { kind: 'secret', key: options.secretTokenKey };
                }
            } catch (err) {
                this.outputChannel?.error(
                    `[CodeForgeAuthManager] Failed to read token from secrets for '${providerId}': ${err}`,
                );
            }
        }

        // 3. Check if auth is skipped
        if (await this.isAuthSkipped(providerId)) {
            return undefined;
        }

        const prompt = options.prompt ?? true;

        // Always try silently first to see if an active session exists (if OAuth is supported
        // and any required provider extension is installed).
        if (this.host.auth.supportsOAuth !== false && !options.disableOAuth) {
            if (this.isExtensionMissing(providerId, options.extensionInstaller)) {
                this.setProviderUnavailable(providerId, true);
            } else {
                const oauthProviderId = options.oauthProviderId ?? providerId;
                try {
                    const silentPromise = this.host.auth.getSession(oauthProviderId, options.scopes, { silent: true });
                    const session = await this.withTimeout(
                        silentPromise,
                        5000,
                        `${providerId} authentication silent check timed out`,
                    );
                    this.setProviderUnavailable(providerId, false);
                    if (session) {
                        return { kind: 'bearer', token: session.accessToken };
                    }
                } catch (e) {
                    const errorStr = String(e);

                    if (this.isProviderUnavailableError(e)) {
                        this.setProviderUnavailable(providerId, true);
                        this.outputChannel?.info(
                            `[CodeForgeAuthManager] ${providerId} authentication provider is not available in host. Using unauthenticated requests only.`,
                        );
                        return undefined;
                    } else {
                        this.outputChannel?.error(
                            `[CodeForgeAuthManager] Failed to get OAuth token silently for ${providerId}: ${errorStr}`,
                        );
                    }
                }
            }
        }

        if (!prompt) {
            return undefined;
        }

        // Check if provider-specific checks indicate we should skip the prompt
        if (options.shouldSkipPrompt?.()) {
            return undefined;
        }

        // Prompting flow
        if (this.hasPromptedThisSession(providerId)) {
            return undefined;
        }
        this.markPromptedThisSession(providerId);

        // Fire and forget the prompt flow so it doesn't block the caller
        this.executePromptFlow(providerId, options).catch((e) => {
            this.outputChannel?.error(`[CodeForgeAuthManager] Detached prompt flow failed for ${providerId}: ${e}`);
        });

        return undefined;
    }

    private async executePromptFlow(
        providerId: string,
        options: {
            scopes: string[];
            promptMessage: string;
            signInLabel?: string;
            extensionInstaller?: ExtensionInstaller;
            alternativeChoice?: AlternativeChoice;
            oauthProviderId?: string;
            disableOAuth?: boolean;
            displayName?: string;
        },
    ): Promise<void> {
        const supportsOAuth = this.host.auth.supportsOAuth !== false && !options.disableOAuth;
        const oauthProviderId = options.oauthProviderId ?? providerId;
        const signInLabel = options.signInLabel ?? t('Sign In');
        const skipLabel = t("Don't Sign In (Skip)");
        const choices: string[] = [];
        if (supportsOAuth) {
            choices.push(signInLabel);
        }
        if (options.alternativeChoice) {
            choices.push(options.alternativeChoice.label);
        }
        if (choices.length === 0) {
            return;
        }
        choices.push(skipLabel);

        try {
            const choice = await this.host.ui.showWarning(options.promptMessage, ...choices);
            if (choice === signInLabel) {
                if (
                    options.extensionInstaller &&
                    this.host.extensions &&
                    !this.host.extensions.hasExtension(options.extensionInstaller.extensionId)
                ) {
                    await this.promptInstallOrPat(options.extensionInstaller, options.alternativeChoice);
                    return;
                }
                const session = await this.host.auth.getSession(oauthProviderId, options.scopes, {
                    createIfNone: true,
                });
                if (session?.accessToken) {
                    this.setProviderUnavailable(providerId, false);
                    this._onDidAuthenticate.fire(providerId);
                }
            } else if (options.alternativeChoice && choice === options.alternativeChoice.label) {
                await options.alternativeChoice.execute();
            } else if (choice === skipLabel) {
                await this.setAuthSkipped(providerId, true);
            }
        } catch (e) {
            this.outputChannel?.error(`[CodeForgeAuthManager] Failed to prompt or sign in for ${providerId}: ${e}`);
            await this.handleAuthError(providerId, e, {
                extensionInstaller: options.extensionInstaller,
                alternativeChoice: options.alternativeChoice,
                displayName: options.displayName,
            });
        }
    }

    /**
     * Helper to perform an OAuth sign in flow.
     * Checks if the required extension is installed (if extensionInstaller is provided).
     * Attempts to acquire the OAuth session.
     * On success, invokes the success callback (e.g. to clear cache).
     * On error, delegates to handleAuthError.
     */
    public async performOAuthSignIn(
        providerId: string,
        scopes: string[],
        options: {
            hasOAuth: boolean;
            clearCache: () => void;
            extensionInstaller?: ExtensionInstaller;
            alternativeChoice?: AlternativeChoice;
            oauthProviderId?: string;
            displayName?: string;
        },
    ): Promise<void> {
        if (
            options.extensionInstaller &&
            this.host.extensions &&
            !this.host.extensions.hasExtension(options.extensionInstaller.extensionId)
        ) {
            await this.promptInstallOrPat(options.extensionInstaller, options.alternativeChoice);
            return;
        }
        const oauthProviderId = options.oauthProviderId ?? providerId;
        try {
            const session = await this.host.auth.getSession(oauthProviderId, scopes, {
                createIfNone: true,
                forceNewSession: options.hasOAuth ? true : undefined,
            });
            if (session) {
                this.setProviderUnavailable(providerId, false);
                const providerName =
                    options.displayName ||
                    options.extensionInstaller?.providerName ||
                    providerId.charAt(0).toUpperCase() + providerId.slice(1);
                void this.host.ui.showInformation(t('Successfully authenticated with {0}.', providerName));
                options.clearCache();
                this._onDidAuthenticate.fire(providerId);
            }
        } catch (e) {
            await this.handleAuthError(providerId, e, {
                extensionInstaller: options.extensionInstaller,
                alternativeChoice: options.alternativeChoice,
                displayName: options.displayName,
            });
        }
    }

    /**
     * Prompts the user to install the missing authentication provider extension or configure a PAT.
     */
    private async promptInstallOrPat(
        extensionInstaller: ExtensionInstaller,
        alternativeChoice?: AlternativeChoice,
    ): Promise<AuthCredential | undefined> {
        if (!this.host.extensions) {
            if (alternativeChoice) {
                const result = await alternativeChoice.execute();
                return result.status === 'success' ? result.credential : undefined;
            }
            return undefined;
        }

        const { providerName, extensionName, extensionId } = extensionInstaller;
        const installAction = t('Install {0} Extension', providerName);
        const patAction = alternativeChoice ? alternativeChoice.label : t('Enter PAT');
        const choices = [installAction];
        if (alternativeChoice) {
            choices.push(patAction);
        }

        const message = alternativeChoice
            ? t(
                  "{0} authentication provider is not available. Please install the official '{1}' extension or configure a Personal Access Token (PAT).",
                  providerName,
                  extensionName,
              )
            : t(
                  "{0} authentication provider is not available. Please install the official '{1}' extension.",
                  providerName,
                  extensionName,
              );

        const choice = await this.host.ui.showErrorMessage(message, ...choices);
        if (choice === installAction) {
            await this.host.extensions?.openExtensionSearch?.(extensionId);
        } else if (alternativeChoice && choice === patAction) {
            const result = await alternativeChoice.execute();
            return result.status === 'success' ? result.credential : undefined;
        }
        return undefined;
    }

    public async handleAuthError(
        providerId: string,
        error: unknown,
        options?: {
            extensionInstaller?: ExtensionInstaller;
            alternativeChoice?: AlternativeChoice;
            displayName?: string;
        },
    ): Promise<AuthCredential | undefined> {
        const errorStr = String(error);
        const isCancelled = errorStr.toLowerCase().includes('cancelled') || errorStr.toLowerCase().includes('canceled');
        if (isCancelled) {
            return undefined;
        }

        const isUnregistered =
            errorStr.includes('not registered') ||
            errorStr.includes('timed out waiting') ||
            errorStr.includes('No authentication provider');

        if (isUnregistered && options?.extensionInstaller) {
            return this.promptInstallOrPat(options.extensionInstaller, options.alternativeChoice);
        } else {
            void this.host.ui.showErrorMessage(
                t('Authentication failed for {0}: {1}', options?.displayName ?? providerId, String(error)),
            );
        }
        return undefined;
    }

    /**
     * Generates custom authentication management items for a provider.
     * Consolidates condition checking, item mapping, and action executions for OAuth,
     * entering/updating PATs, and clearing PATs.
     */
    public async getAuthManageItems(
        providerId: string,
        options: {
            displayName: string;
            scopes: string[];
            envTokenKey: string;
            secretTokenKey: string;
            hasAuth: () => Promise<boolean>;
            clearCache: () => void;
            promptForPat: () => Promise<AuthResult>;
            extensionInstaller?: ExtensionInstaller;
            oauthProviderId?: string;
            disableOAuth?: boolean;
        },
    ): Promise<AuthManageItem[]> {
        this.trackedSecretKeys.add(options.secretTokenKey);
        const supportsOAuth = this.host.auth.supportsOAuth !== false && !options.disableOAuth;
        let hasPat = false;
        try {
            hasPat = await this.secrets.has(options.secretTokenKey);
        } catch {}
        const hasEnv = !!(typeof process !== 'undefined' ? process.env?.[options.envTokenKey] : undefined);
        const hasOAuth =
            supportsOAuth &&
            !this.isExtensionMissing(providerId, options.extensionInstaller) &&
            !hasPat &&
            !hasEnv &&
            (await options.hasAuth());
        const items: AuthManageItem[] = [];

        if (supportsOAuth) {
            items.push({
                label: hasOAuth ? `$(sign-in) ${t('Sign In Again (OAuth)')}` : `$(sign-in) ${t('Sign In (OAuth)')}`,
                description: hasOAuth
                    ? t('Authenticate again or switch {0} accounts', options.displayName)
                    : t('Authenticate with {0} using OAuth', options.displayName),
                execute: async () => {
                    await this.performOAuthSignIn(providerId, options.scopes, {
                        hasOAuth,
                        clearCache: options.clearCache,
                        extensionInstaller: options.extensionInstaller,
                        oauthProviderId: options.oauthProviderId,
                        displayName: options.displayName,
                        alternativeChoice: {
                            label: t('Enter PAT'),
                            execute: options.promptForPat,
                        },
                    });
                },
            });
        }

        items.push({
            label: hasPat
                ? `$(key) ${t('Update Personal Access Token (PAT)')}`
                : `$(key) ${t('Enter Personal Access Token (PAT)')}`,
            description: hasPat
                ? t('Update configured Personal Access Token')
                : t('Configure a personal access token for {0}', options.displayName),
            execute: async () => {
                await options.promptForPat();
            },
        });

        if (hasPat) {
            items.push({
                label: `$(trash) ${t('Clear Personal Access Token (PAT)')}`,
                description: t('Delete the configured Personal Access Token'),
                execute: async () => {
                    try {
                        await this.secrets.delete(options.secretTokenKey);
                        void this.host.ui.showInformation(
                            t('Successfully cleared stored {0} Personal Access Token.', options.displayName),
                        );
                        options.clearCache();
                    } catch (e) {
                        void this.host.ui.showErrorMessage(
                            t('Failed to clear {0} Personal Access Token: {1}', options.displayName, String(e)),
                        );
                    }
                },
            });
        }

        return items;
    }

    /**
     * Clears a stored PAT when a 401 Unauthorized response is received with it,
     * so the provider does not keep retrying a known-invalid token. Bearer
     * credentials (environment variables, OAuth sessions) are not stored here
     * and are left untouched.
     */
    public async clearInvalidCredential(options: { providerId: string; credential: AuthCredential }): Promise<void> {
        if (options.credential.kind !== 'secret') {
            return;
        }
        try {
            this.outputChannel?.info(
                `[CodeForgeAuthManager] Clearing invalid stored PAT for '${options.providerId}'...`,
            );
            await this.secrets.delete(options.credential.key);
        } catch (err) {
            this.outputChannel?.error(
                `[CodeForgeAuthManager] Failed to delete token for '${options.providerId}': ${err}`,
            );
        }
    }

    /**
     * Prompts the user to enter a Personal Access Token (PAT), stores it in secrets storage,
     * logs success/failure, clears the provider's cache, and returns the result.
     */
    public async promptForPat(options: {
        providerId: string;
        displayName: string;
        secretTokenKey: string;
        prompt: string;
        placeHolder: string;
        clearCache: () => void;
    }): Promise<AuthResult> {
        this.trackedSecretKeys.add(options.secretTokenKey);
        const token = await this.host.ui.showInputBox({
            prompt: options.prompt,
            placeHolder: options.placeHolder,
            password: true,
            ignoreFocusOut: true,
        });

        if (token === undefined || token.trim() === '') {
            return { status: 'cancelled' };
        }

        try {
            await this.secrets.store(options.secretTokenKey, token.trim());
            this.outputChannel?.info(`[${options.displayName}Provider] Personal Access Token saved successfully`);
            this.setProviderUnavailable(options.providerId, false);
            options.clearCache();
            this._onDidAuthenticate.fire(options.providerId);
            return { status: 'success', credential: { kind: 'secret', key: options.secretTokenKey } };
        } catch (err) {
            this.outputChannel?.info(
                `[${options.displayName}Provider] Secrets storage is not available to save PAT: ${err}`,
            );
            return { status: 'failure', error: err };
        }
    }
}
