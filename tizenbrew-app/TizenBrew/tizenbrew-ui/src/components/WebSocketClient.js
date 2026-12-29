import i18next from 'i18next';

const WS_URL = 'ws://127.0.0.1:8081';

const Events = {
    Ready: -1,
    AppControlData: 0,
    GetDebugStatus: 1,
    CanLaunchInDebug: 2,
    ReLaunchInDebug: 3,
    GetModules: 4,
    LaunchModule: 5,
    StartService: 6,
    GetServiceStatuses: 7,
    Error: 8,
    CanLaunchModules: 9,
    ModuleAction: 10,
    CheckTizenBrewConfig: 11,
    ResetTizenBrewConfig: 12,
    GetRemoteLogging: 13,
    SetRemoteLogging: 14,
    LogEvent: 15,
    GetGlobalSourceMode: 16,
    SetGlobalSourceMode: 17,
    WebApisPath: 20,
    WebApisCode: 21,
    CheckUpdate: 22,
    InstallUpdate: 23
};

function registerModuleKeys(keys) {
    if (!Array.isArray(keys)) return;
    try {
        if (typeof tizen === 'undefined' || !tizen.tvinputdevice) return;
        for (let i = 0; i < keys.length; i++) {
            try {
                tizen.tvinputdevice.registerKey(keys[i]);
            } catch (err) {}
        }
    } catch (e) {}
}

// Hooks provided by recovery.js (Safe Mode watchdog)
function markHealthy() {
    if (typeof window.__TM_MARK_HEALTHY__ === 'function') {
        window.__TM_MARK_HEALTHY__();
    }
}

function markIntentionalExit() {
    if (typeof window.__TM_MARK_INTENTIONAL_EXIT__ === 'function') {
        window.__TM_MARK_INTENTIONAL_EXIT__();
    }
}

function extendWatchdog(ms) {
    if (typeof window.__TM_EXTEND_WATCHDOG__ === 'function') {
        window.__TM_EXTEND_WATCHDOG__(ms);
    }
}

function getSafeTvIp() {
    try {
        if (typeof webapis !== 'undefined' && webapis.network && typeof webapis.network.getIp === 'function') {
            const ip = webapis.network.getIp();
            if (typeof ip === 'string' && ip.length > 0 && ip !== '0.0.0.0') {
                return ip;
            }
        }
    } catch (e) {}
    return '127.0.0.1';
}

// Returns the actual upstream package.json URL that was used to resolve this module.
// This is what we show in toasts - not the proxy URL.
function getResolvedPackageUrl(module) {
    const { fullName, versionedFullName, sourceMode, moduleType } = module;
    const namePart = fullName.substring(fullName.indexOf('/') + 1);

    if (moduleType === 'gh') {
        // Extract branch from versionedFullName: gh/user/repo@branch -> branch
        const versionedNamePart = (versionedFullName || fullName).substring(
            (versionedFullName || fullName).indexOf('/') + 1
        );
        const secondSlash = versionedNamePart.indexOf('/');
        const repoAndBranch = secondSlash !== -1
            ? versionedNamePart.substring(secondSlash + 1)
            : versionedNamePart;
        const atIdx = repoAndBranch.indexOf('@');
        const branch = atIdx !== -1 ? repoAndBranch.substring(atIdx + 1) : 'main';

        if (sourceMode === 'direct') {
            return `https://raw.githubusercontent.com/${namePart}/refs/heads/${branch}/package.json`;
        }
        return `https://cdn.jsdelivr.net/gh/${namePart}@${branch}/package.json`;
    }

    // npm
    if (sourceMode === 'direct') {
        return `https://unpkg.com/${namePart}/package.json`;
    }
    return `https://cdn.jsdelivr.net/${fullName}/package.json`;
}

class Client {
    constructor(context) {
        this.context = context;
        this.dispatch = context.dispatch.bind(context);
        this.socket = null;
        this.pendingEvents = [];
        this.modulesLoaded = false;
        this.modules = [];
        this.startupToastShown = false;

        this.serviceLaunchAttempted = false;
        this.hasEverConnected = false;
        this.isRelaunchingInDebug = false;
        this.isNavigatingToModule = false;
        this.destroyed = false;

        this.connectAttempt = 0;
        this.canLaunchRetryCount = 0;
        this.modulesRetryCount = 0;
        this.brokenModuleRetryCount = 0;

        this.reconnectTimer = null;
        this.modulesPollTimer = null;
        this.canLaunchRetryTimer = null;
        this.exitFallbackTimer = null;
        this.visibilityHandler = null;

        this.start();
    }

    start() {
        if (this.destroyed) return;

        // If Samsung Smart Hub prelaunched the app hidden in background, wait until visible
        if (typeof document !== 'undefined' && typeof document.hidden === 'boolean' && document.hidden) {
            this.visibilityHandler = () => {
                if (!document.hidden && !this.destroyed) {
                    document.removeEventListener('visibilitychange', this.visibilityHandler);
                    this.visibilityHandler = null;
                    this.connect();
                }
            };
            document.addEventListener('visibilitychange', this.visibilityHandler);
            return;
        }

        this.connect();
    }

    clearTimers() {
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
        if (this.modulesPollTimer) {
            clearTimeout(this.modulesPollTimer);
            this.modulesPollTimer = null;
        }
        if (this.canLaunchRetryTimer) {
            clearTimeout(this.canLaunchRetryTimer);
            this.canLaunchRetryTimer = null;
        }
        if (this.exitFallbackTimer) {
            clearTimeout(this.exitFallbackTimer);
            this.exitFallbackTimer = null;
        }
    }

    destroy() {
        this.destroyed = true;
        this.clearTimers();
        if (this.visibilityHandler) {
            document.removeEventListener('visibilitychange', this.visibilityHandler);
            this.visibilityHandler = null;
        }
        this.cleanupSocket();
    }

    cleanupSocket() {
        if (this.socket) {
            try {
                this.socket.onopen = null;
                this.socket.onmessage = null;
                this.socket.onerror = null;
                this.socket.onclose = null;
                this.socket.close();
            } catch (e) {}
            this.socket = null;
        }
    }

    connect() {
        if (this.destroyed || this.isRelaunchingInDebug || this.isNavigatingToModule) return;
        this.cleanupSocket();

        let ws;
        try {
            ws = new WebSocket(WS_URL);
        } catch (e) {
            this.scheduleReconnect();
            return;
        }

        this.socket = ws;
        let opened = false;

        ws.onopen = () => {
            if (this.destroyed || this.socket !== ws) return;
            opened = true;
            this.connectAttempt = 0;
            this.hasEverConnected = true;
            this.dispatch({
                type: 'SET_STATE',
                payload: this.serviceLaunchAttempted ? 'service.started' : 'service.alreadyRunning'
            });
            this.onOpen();
        };

        ws.onmessage = (event) => {
            if (this.destroyed || this.socket !== ws) return;
            this.onMessage(event);
        };

        ws.onerror = () => {
            if (this.destroyed || this.socket !== ws) return;

            if (!opened && !this.serviceLaunchAttempted && typeof tizen !== 'undefined') {
                this.launchTizenService();
            }
        };

        ws.onclose = () => {
            if (this.destroyed || this.socket !== ws) return;
            this.socket = null;

            if (this.isRelaunchingInDebug || this.isNavigatingToModule) {
                return;
            }

            if (!opened && !this.serviceLaunchAttempted && typeof tizen !== 'undefined') {
                this.launchTizenService();
                return;
            }

            this.scheduleReconnect();
        };
    }

    launchTizenService() {
        if (this.serviceLaunchAttempted || this.destroyed) return;
        this.serviceLaunchAttempted = true;
        extendWatchdog(25000);

        try {
            const pkgId = tizen.application.getCurrentApplication().appInfo.packageId;
            const serviceId = `${pkgId}.StandaloneService`;

            tizen.application.launchAppControl(
                new tizen.ApplicationControl('http://tizen.org/appcontrol/operation/service'),
                serviceId,
                () => {
                    if (this.destroyed) return;
                    this.dispatch({
                        type: 'SET_STATE',
                        payload: 'service.started'
                    });
                    // Wait in-place for the service to bind 127.0.0.1:8081 - never reload the page
                    this.scheduleReconnect(300);
                },
                (e) => {
                    if (this.destroyed) return;
                    markHealthy();
                    this.dispatch({
                        type: 'SET_ERROR',
                        payload: {
                            message: `Launch Service failed: ${e && e.message ? e.message : e}`,
                            disappear: false
                        }
                    });
                }
            );
        } catch (err) {
            this.scheduleReconnect(500);
        }
    }

    scheduleReconnect(overrideDelayMs) {
        if (this.destroyed || this.isRelaunchingInDebug || this.isNavigatingToModule || this.reconnectTimer) {
            return;
        }

        this.connectAttempt += 1;
        const maxInitialAttempts = 25;

        if (!this.hasEverConnected && this.connectAttempt > maxInitialAttempts) {
            markHealthy();
            this.dispatch({
                type: 'SET_ERROR',
                payload: {
                    message: 'errors.serviceDidntConnectYet',
                    disappear: false
                }
            });
            return;
        }

        // Fast initial polling while service starts (250ms -> 400ms -> 600ms -> 800ms -> 1200ms)
        const delayMs = typeof overrideDelayMs === 'number'
            ? overrideDelayMs
            : Math.min(2000, 200 + this.connectAttempt * 150);

        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            this.connect();
        }, delayMs);
    }

    shouldRelaunchInDebug(payload) {
        const alreadyDebugging = payload.rwiDebug || payload.webDebug || payload.appDebug || payload.tizenDebug;
        if (alreadyDebugging) return false;

        // Store the last relaunch time in localStorage, not sessionStorage.
        // sessionStorage can be lost when the app exits for the relaunch, and
        // then every start relaunches again: the app closes in a loop.
        const relaunchKey = 'tizenbrew_debug_relaunch_attempt';
        const now = Date.now();
        let lastAttempt = 0;
        try {
            lastAttempt = Number(window.localStorage.getItem(relaunchKey) || 0);
        } catch (e) {}

        if (now - lastAttempt < 30000) return false;

        try {
            window.localStorage.setItem(relaunchKey, String(now));
        } catch (e) {}
        return true;
    }

    onOpen() {
        // Fetch remote logging config immediately so window.__tbLog works for all subsequent actions.
        this.send({ type: Events.GetRemoteLogging });

        let data = [];
        try {
            if (typeof tizen !== 'undefined') {
                data = tizen.application.getCurrentApplication().getRequestedAppControl().appControl.data || [];
            }
        } catch (e) {}

        if (data.length > 0 && data[0].value && data[0].value.length > 0) {
            try {
                const parsedData = JSON.parse(data[0].value[0]);
                const moduleName = parsedData.moduleName;
                const moduleType = parsedData.moduleType;
                const args = parsedData.args;

                if (!moduleName || !moduleType) {
                    return this.send({ type: Events.GetDebugStatus });
                }

                this.send({
                    type: Events.AppControlData,
                    payload: { package: `${moduleType}/${moduleName}`, args }
                });
            } catch (e) {
                this.send({ type: Events.GetDebugStatus });
            }
        } else {
            this.send({ type: Events.GetDebugStatus });
        }
    }

    performIntentionalExit() {
        if (this.exitFallbackTimer) {
            clearTimeout(this.exitFallbackTimer);
            this.exitFallbackTimer = null;
        }
        markIntentionalExit();
        this.cleanupSocket();
        try {
            if (typeof tizen !== 'undefined') {
                tizen.application.getCurrentApplication().exit();
            }
        } catch (e) {}
    }

    navigateToUrl(url) {
        if (!url) return;
        this.isNavigatingToModule = true;
        markIntentionalExit();
        window.location.href = url;
    }

    onMessage(event) {
        let data;
        try {
            data = JSON.parse(event.data);
        } catch (e) {
            return;
        }
        if (!data || typeof data !== 'object') return;
        const { type, payload } = data;
        const toast = window.__globalToast;

        switch (type) {
            case Events.AppControlData: {
                this.send({ type: Events.GetDebugStatus });
                break;
            }

            case Events.GetDebugStatus: {
                this.dispatch({ type: 'SET_DEBUG_STATUS', payload });

                if (this.shouldRelaunchInDebug(payload)) {
                    this.canLaunchRetryCount = 0;
                    this.send({ type: Events.CanLaunchInDebug });
                } else {
                    this.modulesRetryCount = 0;
                    this.send({ type: Events.GetModules });
                }
                break;
            }

            case Events.CanLaunchInDebug: {
                if (payload === true) {
                    if (this.isRelaunchingInDebug) break;
                    this.isRelaunchingInDebug = true;
                    markIntentionalExit();

                    const tvIP = getSafeTvIp();
                    this.send({
                        type: Events.ReLaunchInDebug,
                        payload: { tvIP }
                    });

                    // Wait for service ACK so ReLaunchInDebug is delivered before exit()
                    this.exitFallbackTimer = setTimeout(() => {
                        this.performIntentionalExit();
                    }, 450);
                } else if (payload === null) {
                    if (this.canLaunchRetryCount < 6) {
                        this.canLaunchRetryCount += 1;
                        if (this.canLaunchRetryTimer) clearTimeout(this.canLaunchRetryTimer);
                        this.canLaunchRetryTimer = setTimeout(() => {
                            this.canLaunchRetryTimer = null;
                            this.send({ type: Events.CanLaunchInDebug });
                        }, 500);
                    } else {
                        markHealthy();
                        this.dispatch({
                            type: 'SET_ERROR',
                            payload: { message: 'errors.debuggingNotEnabled', disappear: false }
                        });
                    }
                } else {
                    // Handled configuration error (Developer Mode / Host PC IP not set to 127.0.0.1).
                    // Mark UI healthy so Safe Mode does not hijack this helpful error banner
                    markHealthy();
                    this.dispatch({
                        type: 'SET_ERROR',
                        payload: { message: 'errors.debuggingNotEnabled', disappear: false }
                    });
                    // Also still load modules so user can access Settings / About / Module Manager
                    this.send({ type: Events.GetModules });
                }
                break;
            }

            case Events.ReLaunchInDebug: {
                if (this.isRelaunchingInDebug) {
                    this.performIntentionalExit();
                }
                break;
            }

            case Events.GetModules: {
                if (payload === null || payload === undefined) {
                    // Keep asking until the service sends the module list. Fast
                    // retries first, then slower polling. Never stop on a timer,
                    // so the list loads without pressing Refresh.
                    this.modulesRetryCount += 1;
                    const retryDelay = this.modulesRetryCount <= 20 ? 500 : 1500;
                    if (this.modulesPollTimer) clearTimeout(this.modulesPollTimer);
                    this.modulesPollTimer = setTimeout(() => {
                        this.modulesPollTimer = null;
                        if (!this.destroyed) {
                            this.send({ type: Events.GetModules });
                        }
                    }, retryDelay);
                    return;
                }

                this.modulesRetryCount = 0;
                if (this.modulesPollTimer) {
                    clearTimeout(this.modulesPollTimer);
                    this.modulesPollTimer = null;
                }

                // Payload is { modules, defaultModule, rateLimitedModules }
                // but the service may send a plain array for backwards compat
                const modules = Array.isArray(payload) ? payload : (payload.modules || []);
                const defaultModule = Array.isArray(payload) ? '' : (payload.defaultModule || '');
                const rateLimitedModules = Array.isArray(payload) ? [] : (payload.rateLimitedModules || []);

                // If some modules failed to load (for example because the TV
                // network was not ready), keep asking for the list. The service
                // also retries and pushes the list when it changes.
                const hasBrokenModule = modules.some(m => m && (m.isBroken || !m.appPath));
                if (hasBrokenModule && this.brokenModuleRetryCount < 30) {
                    this.brokenModuleRetryCount += 1;
                    this.modulesPollTimer = setTimeout(() => {
                        this.modulesPollTimer = null;
                        if (!this.destroyed) {
                            this.send({ type: Events.GetModules });
                        }
                    }, 3000);
                } else if (!hasBrokenModule) {
                    this.brokenModuleRetryCount = 0;
                }

                this.dispatch({ type: 'SET_MODULES', payload: modules });
                this.dispatch({ type: 'SET_DEFAULT_MODULE', payload: defaultModule });
                this.modules = modules;
                const wasFirstLoad = !this.modulesLoaded;
                this.modulesLoaded = true;
                markHealthy();
                this.send({ type: Events.Ready });

                window.__tbLog && window.__tbLog('INFO', 'modules', (wasFirstLoad ? 'Startup' : 'Reload') + ': ' + modules.length + ' module(s)' + (defaultModule ? ' | default=' + defaultModule : '') + (rateLimitedModules.length > 0 ? ' | rateLimited=' + rateLimitedModules.join(', ') : ''));

                // Per-module detail logs - deferred 2 s so all WS startup
                // messages are processed before fetch() calls fire.
                var _mods = modules, _wasFirst = wasFirstLoad;
                setTimeout(function() {
                    if (!window.__tbLog) return;
                    _mods.forEach(function(m) {
                        var pkgUrl = getResolvedPackageUrl(m);
                        var configured = (m.sourceMode || 'cdn').toUpperCase();
                        var used = m.rateLimited ? 'CDN-FALLBACK' : configured;
                        var ok = m.appName && m.appName !== 'Unknown Module';
                        window.__tbLog(ok ? 'INFO' : 'WARN', 'modules',
                            (ok ? '' : '[UNKNOWN] ') + (m.appName || m.fullName) + ' ' + (m.version ? 'v' + m.version : '(no version)')
                            + ' | configured=' + configured + ' used=' + used
                            + (m.rateLimited ? ' [rate-limited]' : '')
                            + '\n  pkg=' + pkgUrl
                            + '\n  app=' + (m.appPath || '(none)')
                        );
                    });
                }, 2000);

                if (window.TIZEN_WEBAPIS_PATH) {
                    this.send({ type: Events.WebApisPath, payload: window.TIZEN_WEBAPIS_PATH });
                    fetch(window.TIZEN_WEBAPIS_PATH)
                        .then(res => res.text())
                        .then(code => { this.send({ type: Events.WebApisCode, payload: code }); })
                        .catch(err => console.error('[WebSocketClient] Failed to fetch webapis code:', err));
                }

                // Startup toasts - delay 800ms to ensure __globalToast is registered
                // by the time we try to use it (race condition on first render).
                if (!this.startupToastShown && modules.length > 0) {
                    this.startupToastShown = true;
                    setTimeout(() => {
                        const t = window.__globalToast;
                        if (!t) return;

                        // Rate-limit warning first
                        if (rateLimitedModules.length > 0) {
                            t.error(`⚠️ GitHub rate limit hit — ${rateLimitedModules.join(', ')} loaded from CDN fallback`, 12000);
                        }

                        modules.forEach((module, idx) => {
                            setTimeout(() => {
                                const pkgUrl = getResolvedPackageUrl(module);
                                const label = module.appName && module.appName !== 'Unknown Module'
                                    ? `${module.appName} (${module.version || '?'})`
                                    : module.fullName;
                                const status = module.appName === 'Unknown Module' ? '❌' : '✅';
                                const src = (module.sourceMode || 'cdn').toUpperCase();
                                const rl = module.rateLimited ? ' ⚠️RL' : '';
                                t.info(`${status} ${label} [${src}${rl}]\n${pkgUrl}`, 10000);
                            }, idx * 500);
                        });
                    }, 800);
                }

                this.processPendingEvents();
                break;
            }

            case Events.Error: {
                const errText = typeof payload === 'string'
                    ? payload
                    : (payload && payload.message ? payload.message : 'Unknown service error');
                this.dispatch({
                    type: 'SET_ERROR',
                    payload: {
                        message: errText,
                        disappear: true
                    }
                });
                break;
            }

            case Events.CanLaunchModules: {
                this.dispatch({ type: 'SET_STATE', payload: 'service.connected' });
                if (payload && payload.type === 'autolaunch') {
                    this.dispatch({
                        type: 'SET_AUTOLAUNCH',
                        payload: { autoLaunchModule: payload.module }
                    });
                }

                if (!this.modulesLoaded) {
                    this.pendingEvents.push({ type, payload });
                } else {
                    this.handleCanLaunchModules(payload);
                }
                break;
            }

            case Events.LaunchModule: {
                const module = this.modules.find(mdl => mdl.fullName === payload || mdl.name === payload);
                if (module && module.appPath) {
                    registerModuleKeys(module.keys);
                    this.navigateToUrl(module.appPath);
                }
                break;
            }

            case Events.CheckTizenBrewConfig: {
                if (!toast) break;
                if (!payload.exists) {
                    toast.info(i18next.t('tizenBrewConfig.notFound'));
                    break;
                }
                if (payload.error) {
                    toast.error(i18next.t('tizenBrewConfig.statError', { error: payload.error }));
                    break;
                }

                const sizeKb = (payload.size / 1024).toFixed(1);
                const mtime  = new Date(payload.mtime).toLocaleString();
                const permStr = [
                    payload.readable ? i18next.t('tizenBrewConfig.readable') : null,
                    payload.writable ? i18next.t('tizenBrewConfig.writable') : null,
                ].filter(Boolean).join(', ') || i18next.t('tizenBrewConfig.noPermissions');
                const modeStr = payload.mode ? ` (0${payload.mode})` : '';

                let msg = i18next.t('tizenBrewConfig.fileInfo', {
                    sizeKb,
                    mtime,
                    permStr: `${permStr}${modeStr}`
                });

                if (payload.parseError) {
                    msg += '\n\n⚠️ ' + payload.parseError;
                } else if (payload.config !== null && payload.config !== undefined) {
                    msg += '\n\n' + JSON.stringify(payload.config, null, 2);
                }

                if (payload.attemptedPermissionFix) {
                    if (payload.permissionFixApplied) {
                        if (payload.modeBefore === payload.mode) {
                            msg += '\n\n' + i18next.t('tizenBrewConfig.permFix.noChange', { mode: payload.mode });
                        } else {
                            msg += '\n\n' + i18next.t('tizenBrewConfig.permFix.applied', {
                                before: payload.modeBefore,
                                after:  payload.mode
                            });
                        }
                    } else {
                        msg += '\n\n' + i18next.t('tizenBrewConfig.permFix.failed');
                    }
                }

                toast.info(msg, 12000);

                if (payload.config !== null && payload.config !== undefined) {
                    window.__tbLog && window.__tbLog('INFO', 'config-check', 'Full config: ' + JSON.stringify(payload.config));
                }
                break;
            }

            case Events.ResetTizenBrewConfig: {
                if (!toast) break;
                const msgs = {
                    success: () => {
                        toast.success(i18next.t('tizenBrewConfig.resetSuccess'));
                        this.send({ type: Events.GetModules, payload: true });
                    },
                    notFound:         () => toast.info(i18next.t('tizenBrewConfig.notFound')),
                    permissionDenied: () => toast.error(i18next.t('tizenBrewConfig.permissionDenied'), 8000),
                    error:            () => toast.error(i18next.t('tizenBrewConfig.resetError', { error: payload.message }), 8000),
                };
                (msgs[payload.status] ?? (() => {}))();
                break;
            }

            case Events.GetRemoteLogging: {
                this.dispatch({ type: 'SET_REMOTE_LOGGING', payload });
                // Log startup message now that remoteLogging state is known.
                // Use setTimeout so the dispatch above has flushed into logStateRef.
                if (payload && payload.enabled) {
                    var _rl = payload;
                    setTimeout(function() {
                        window.__tbLog && window.__tbLog('INFO', 'startup', 'TizenBrew UI connected | remote logging active | receiver=' + _rl.ip + ':' + (_rl.port || 3030));
                    }, 0);
                }
                break;
            }

            case Events.SetRemoteLogging: {
                if (toast && payload && payload.ok) toast.success('Remote logging settings saved');
                break;
            }
        }
    }

    handleCanLaunchModules(payload) {
        const debugStatus = this.context.state.sharedData.debugStatus;
        debugStatus.webDebug = true;
        this.context.dispatch({ type: 'SET_DEBUG_STATUS', payload: debugStatus });

        if (payload) {
            if (payload.type === 'autolaunch' && !window.shouldDisableAutoLaunch) {
                const module = this.modules.find(mdl => mdl.fullName === payload.module);
                if (!module || !module.appPath) {
                    this.context.dispatch({
                        type: 'SET_ERROR',
                        payload: { message: 'errors.moduleNotFound', args: { moduleName: payload.module }, disappear: true }
                    });
                    return;
                }
                registerModuleKeys(module.keys);
                this.send({ type: Events.LaunchModule, payload: module });
                if (!module.evaluateScriptOnDocumentStart) {
                    setTimeout(() => this.navigateToUrl(module.appPath), 80);
                }
            } else if (payload.type === 'appControl') {
                const module = payload.module;
                if (!module || !module.appPath) return;
                registerModuleKeys(module.keys);
                this.send({ type: Events.LaunchModule, payload: module });
                if (!module.evaluateScriptOnDocumentStart) {
                    let targetUrl = module.appPath;
                    if (payload.args) {
                        targetUrl = targetUrl.includes('?')
                            ? `${targetUrl}&${payload.args}`
                            : `${targetUrl}?${payload.args}`;
                    }
                    setTimeout(() => this.navigateToUrl(targetUrl), 80);
                }
            }
        }
    }

    processPendingEvents() {
        while (this.pendingEvents.length > 0) {
            const event = this.pendingEvents.shift();
            if (event.type === Events.CanLaunchModules) {
                this.handleCanLaunchModules(event.payload);
            }
        }
    }

    send(data) {
        if (this.socket && this.socket.readyState === WebSocket.OPEN) {
            try {
                this.socket.send(JSON.stringify(data));
                return true;
            } catch (e) {
                return false;
            }
        }
        return false;
    }
}

export { Events, getResolvedPackageUrl };
export default Client;
