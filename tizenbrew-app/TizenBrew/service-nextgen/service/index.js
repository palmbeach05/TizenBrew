"use strict";

let serviceStarted = false;

module.exports.onStart = function () {
    if (serviceStarted) {
        console.log('Service already started');
        return;
    }
    serviceStarted = true;
    console.log('Service started');

    // Never allow a single transient error to kill the Tizen background service
    process.on('uncaughtException', (err) => {
        console.error('Uncaught exception in TizenBrew service:', err && err.stack ? err.stack : err);
    });
    process.on('unhandledRejection', (reason) => {
        console.error('Unhandled promise rejection in TizenBrew service:', reason);
    });

    const express = require('express');
    const fetch = require('node-fetch');
    const path = require('path');
    const { readConfig, writeConfig, getModuleEntryName } = require('./utils/configuration.js');
    const loadModules = require('./utils/moduleLoader.js');
    const { startDebugging, setWebApisPath } = require('./utils/debugger.js');
    const startService = require('./utils/serviceLauncher.js');
    const { checkForUpdate, installUpdate } = require('./utils/selfUpdater.js');
    const { SDB_HOST, SDB_PORT, SimpleSdbClient, delay } = require('./utils/sdbClient.js');
    const { Connection, Events } = require('./utils/wsCommunication.js');
    const { existsSync, readFileSync, statSync, unlinkSync, chmodSync } = require('fs');
    const logBus = require('./utils/logBus.js');
    const remoteLogger = require('./utils/remoteLogger.js');
    // ws-old (ws@4) works on all Tizen Node runtimes (v4.4.3 through v8+).
    // ws-new (ws@8) uses optional-chaining syntax that crashes on Node 6 (Tizen 4/5).
    const WebSocket = require('ws-old');

    const TB_CONFIG = '/home/owner/share/tizenbrewConfig.json';

    // Initialise remote logger from saved config
    const _startupCfg = readConfig();
    remoteLogger.start(_startupCfg.remoteLogging);
    logBus.log('INFO', 'service', 'TizenBrew service started', { nodeVersion: process.version });

    const app = express();
    let deviceIP = '127.0.0.1';
    let isTizen3 = false;
    try {
        const platformVersion = tizen.systeminfo.getCapability('http://tizen.org/feature/platform.version');
        isTizen3 = typeof platformVersion === 'string' && platformVersion.indexOf('3.0') === 0;
    } catch (e) {}

    // Log relay - TizenTube POSTs log entries here; we pipe them into logBus
    // so remoteLogger forwards them to the receiver over native http.request.
    app.options('/tv-log', (req, res) => {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
        res.end();
    });
    app.post('/tv-log', (req, res) => {
        res.setHeader('Access-Control-Allow-Origin', '*');
        let body = '';
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', () => {
            logBus.log('DEBUG', 'tv-log', 'POST received, body length: ' + body.length + ', body: ' + body.slice(0, 300));
            try {
                const entry = JSON.parse(body);
                logBus.log(entry.level || 'INFO', entry.context || 'TizenTube', entry._formatted || entry.message || '');
            } catch (err) {
                logBus.log('ERROR', 'tv-log', 'JSON.parse failed: ' + String(err) + ' | raw: ' + JSON.stringify(body.slice(0, 200)));
            }
            res.end('{"ok":true}');
        });
    });

    // HTTP Proxy for modules
    app.all('*', (req, res) => {
        if (req.url && req.url.indexOf('/module/') === 0) {
            const splittedUrl = req.url.split('/');
            const encodedModuleName = splittedUrl[2];
            if (!encodedModuleName) {
                return res.status(400).send('Missing module name');
            }
            let moduleName;
            try {
                moduleName = decodeURIComponent(encodedModuleName);
            } catch (e) {
                return res.status(400).send('Invalid module name encoding');
            }

            const filePathWithQuery = req.url.replace(`/module/${encodedModuleName}/`, '');
            const queryIndex = filePathWithQuery.indexOf('?');
            const filePath = queryIndex === -1 ? filePathWithQuery : filePathWithQuery.substring(0, queryIndex);
            const queryString = queryIndex === -1 ? '' : filePathWithQuery.substring(queryIndex + 1);

            const cfg = readConfig();
            const globalSourceMode = cfg.globalSourceMode || 'cdn';
            const sourceMode = queryString.indexOf('sourceMode=direct') !== -1 ? 'direct' : globalSourceMode;
            if (sourceMode === 'direct') logBus.log('DEBUG', 'proxy', 'source mode: direct for ' + moduleName);

            const cacheBuster = `?t=${Date.now()}`;

            function getGitHubRepo(name) {
                if (name.indexOf('gh/') === 0) return name.substring(3);
                if (name.indexOf('npm/') === 0) return null;
                return name;
            }

            let upstreamUrl;

            if (moduleName.indexOf('@') !== -1) {
                const atIdx = moduleName.lastIndexOf('@');
                const rawRepo = moduleName.substring(0, atIdx);
                const tag = moduleName.substring(atIdx + 1);
                const repo = getGitHubRepo(rawRepo);
                if (repo) {
                    upstreamUrl = sourceMode === 'direct'
                        ? `https://raw.githubusercontent.com/${repo}/${tag}/${filePath}`
                        : `https://cdn.jsdelivr.net/gh/${repo}@${tag}/${filePath}`;
                } else {
                    const npmName = rawRepo.replace(/^npm\//, '');
                    upstreamUrl = sourceMode === 'direct'
                        ? `https://unpkg.com/${npmName}/${filePath}`
                        : `https://cdn.jsdelivr.net/${rawRepo}@${tag}/${filePath}`;
                }
            } else {
                const repo = getGitHubRepo(moduleName);
                if (repo) {
                    upstreamUrl = sourceMode === 'direct'
                        ? `https://raw.githubusercontent.com/${repo}/main/${filePath}`
                        : `https://cdn.jsdelivr.net/gh/${repo}/${filePath}`;
                } else {
                    const npmName = moduleName.replace(/^npm\//, '');
                    upstreamUrl = sourceMode === 'direct'
                        ? `https://unpkg.com/${npmName}/${filePath}`
                        : `https://cdn.jsdelivr.net/${moduleName}/${filePath}`;
                }
            }

            logBus.log('DEBUG', 'proxy', req.method + ' /' + filePath + ' (' + sourceMode + ') -> ' + upstreamUrl);
            const { getAgent } = require('./utils/moduleSource.js');
            fetch(`${upstreamUrl}${cacheBuster}`, { agent: getAgent, timeout: 12000 })
                .then(fetchRes => {
                    logBus.log('DEBUG', 'proxy', 'HTTP ' + fetchRes.status + ' <- ' + upstreamUrl);
                    if (!fetchRes.ok) {
                        return res.status(fetchRes.status).send('Failed to fetch module asset');
                    }
                    res.setHeader('Access-Control-Allow-Origin', '*');
                    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
                    res.setHeader('Pragma', 'no-cache');
                    res.setHeader('Expires', '0');
                    const ext = path.basename(filePath).split('.').slice(-1)[0].split('?')[0];
                    if (ext) {
                        try {
                            res.type(ext);
                        } catch (e) {}
                    }
                    fetchRes.body.pipe(res);
                })
                .catch(err => {
                    logBus.log('ERROR', 'proxy', 'upstream fetch failed: ' + err + ' for ' + upstreamUrl);
                    if (!res.headersSent) {
                        res.status(502).send('Failed to fetch module asset');
                    }
                });
        } else {
            res.send(deviceIP || '127.0.0.1');
        }
    });

    const httpServer = app.listen(8081, '127.0.0.1');
    httpServer.on('error', (err) => {
        console.error('HTTP server error on 127.0.0.1:8081:', err && err.message ? err.message : err);
    });

    const wsServer = new WebSocket.Server({ server: httpServer });
    wsServer.on('error', (err) => {
        console.error('WebSocket server error:', err && err.message ? err.message : err);
    });

    let mainWsConn = null;
    let canLaunchInDebug = null;
    let activeDebugSdb = null;

    function getMainWsConn() {
        return mainWsConn && mainWsConn.isOpen() ? mainWsConn : null;
    }

    // The KrX3D module service and debugger look the connection up in the
    // shared services map under 'wsConn', so keep it in sync with mainWsConn.
    function setMainWsConn(wsConn) {
        mainWsConn = wsConn;
        if (wsConn) {
            services.set('wsConn', wsConn);
        }
    }

    function refreshCanLaunchInDebugStatus() {
        return fetch('http://127.0.0.1:8001/api/v2/', { timeout: 4000 })
            .then(res => res.json())
            .then(json => {
                const dev = json && json.device;
                canLaunchInDebug = Boolean(
                    dev &&
                    (dev.developerIP === '127.0.0.1' || dev.developerIP === '1.0.0.127') &&
                    String(dev.developerMode) === '1'
                );
                logBus.log('DEBUG', 'debug', 'canLaunchInDebug: ' + canLaunchInDebug);
                return canLaunchInDebug;
            })
            .catch(err => {
                logBus.log('ERROR', 'debug', '8001 fetch failed: ' + err);
                canLaunchInDebug = false;
                return canLaunchInDebug;
            });
    }

    refreshCanLaunchInDebugStatus();

    const inDebug = {
        tizenDebug: false,
        webDebug: false,
        appDebug: false,
        rwiDebug: false
    };

    const debugSession = {
        id: 0,
        state: 'idle', // 'idle' | 'relaunching' | 'attaching' | 'attached'
        startedAt: 0,
        relaunchTimer: null,
        watchdogTimer: null
    };

    const services = new Map();
    const queuedEvents = [];
    let modulesCache = loadModules.getCachedModulesForConfig();
    let modulesLoadPromise = null;
    let modulesRetryTimer = null;
    let modulesRetryAttempt = 0;
    let lastModulesSignature = '';

    const currentModule = {
        name: '',
        fullName: '',
        versionedFullName: '',
        version: '',
        launchId: 0,
        appPath: '',
        moduleType: '',
        packageType: '',
        serviceFile: '',
        mainFile: '',
        tizenAppId: '',
        sourceMode: '',
        evaluateScriptOnDocumentStart: false
    };

    const appControlData = {
        module: null,
        args: null
    };

    function normalizeServiceAutoLaunchList(value) {
        if (Array.isArray(value)) {
            return value.filter(moduleName => typeof moduleName === 'string' && moduleName.length > 0);
        }
        if (typeof value === 'string' && value.length > 0) {
            return [value];
        }
        return [];
    }

    function modulesSignature(modules) {
        if (!Array.isArray(modules)) return '';
        return modules.map(m => [
            m.fullName || '',
            m.appName || '',
            m.version || '',
            m.appPath || '',
            m.isBroken ? '1' : '0',
            m.rateLimited ? '1' : '0'
        ].join('|')).join(';;');
    }

    function launchAutoStartServices(modules) {
        if (!Array.isArray(modules)) return;
        const serviceModuleList = normalizeServiceAutoLaunchList(readConfig().autoLaunchServiceList);
        if (serviceModuleList.length === 0) return;
        serviceModuleList.forEach(moduleId => {
            const service = modules.find(m => (m.fullName === moduleId || m.name === moduleId) && m.serviceFile);
            if (!service || !service.serviceFile || service.isBroken) return;
            const existing = services.get(service.fullName);
            if (!existing) {
                startService(service, services);
            } else if (existing.hasCrashed && !existing.isLoading) {
                services.delete(service.fullName);
                startService(service, services);
            }
        });
    }

    // If the TV network was not ready at boot, some modules load as broken
    // ("Unknown Module"). Retry them in the background until they load.
    function scheduleModulesRetry(modules) {
        const hasBroken = Array.isArray(modules) && modules.some(m => m && m.isBroken);
        if (!hasBroken) {
            modulesRetryAttempt = 0;
            if (modulesRetryTimer) {
                clearTimeout(modulesRetryTimer);
                modulesRetryTimer = null;
            }
            return;
        }
        if (modulesRetryTimer || modulesRetryAttempt >= 6) return;
        modulesRetryAttempt += 1;
        const delayMs = Math.min(30000, 2000 * modulesRetryAttempt);
        logBus.log('WARN', 'moduleLoader', 'Some modules failed to load, retry ' + modulesRetryAttempt + '/6 in ' + delayMs + 'ms');
        modulesRetryTimer = setTimeout(() => {
            modulesRetryTimer = null;
            refreshModules(false);
        }, delayMs);
    }

    function refreshModules(force) {
        if (force) {
            startDebugging.clearModulesCache();
        }
        if (modulesLoadPromise && !force) {
            return modulesLoadPromise;
        }
        const promise = loadModules()
            .then(modules => {
                modulesCache = modules;
                launchAutoStartServices(modules);
                scheduleModulesRetry(modules);
                pushModulesUpdate(modules);
                return modules;
            })
            .catch(err => {
                logBus.log('ERROR', 'moduleLoader', 'loadModules failed: ' + (err && err.message ? err.message : err));
                scheduleModulesRetry([{ isBroken: true }]);
                return modulesCache || [];
            });

        modulesLoadPromise = promise;
        promise.then(() => {
            if (modulesLoadPromise === promise) {
                modulesLoadPromise = null;
            }
        });
        return promise;
    }

    // Start loading modules immediately in background on service boot
    if (modulesCache) {
        launchAutoStartServices(modulesCache);
    }
    refreshModules(false);

    function closeActiveDebugSdb() {
        if (activeDebugSdb) {
            try {
                activeDebugSdb.close();
            } catch (e) {}
            activeDebugSdb = null;
        }
    }

    function launchDebugViaSdb(ip, mdl, sessionId) {
        if (sessionId !== debugSession.id) {
            return;
        }

        deviceIP = ip || deviceIP || '127.0.0.1';
        let appId = 'xvvl3S1bvH.TizenBrewStandalone';
        try {
            const tbPackageId = tizen.application.getAppInfo().packageId;
            if (tbPackageId) {
                appId = `${tbPackageId}.TizenBrewStandalone`;
            }
        } catch (e) {}

        const maxAttempts = 3;

        const attemptLaunch = (attempt) => {
            if (sessionId !== debugSession.id) {
                return Promise.resolve();
            }

            closeActiveDebugSdb();
            const sdb = new SimpleSdbClient(SDB_HOST, SDB_PORT);
            activeDebugSdb = sdb;

            return sdb.connect(2, 600)
                .then(() => {
                    if (sessionId !== debugSession.id) {
                        sdb.close();
                        return null;
                    }
                    return sdb.launchDebugApp(appId, isTizen3, 8000);
                })
                .then(result => {
                    if (!result || sessionId !== debugSession.id) {
                        return;
                    }

                    logBus.log('INFO', 'debug', `SDB debug launched ${appId} on port ${result.port}`);
                    debugSession.state = 'attaching';
                    startDebugging(result.port, queuedEvents, services, deviceIP, mdl, inDebug, appControlData, false, undefined, sessionId);
                })
                .catch(err => {
                    sdb.close();
                    if (activeDebugSdb === sdb) {
                        activeDebugSdb = null;
                    }
                    if (sessionId !== debugSession.id) {
                        return;
                    }
                    logBus.log('ERROR', 'debug', `SDB debug launch attempt ${attempt}/${maxAttempts} failed: ` + (err && err.message ? err.message : err));
                    if (attempt < maxAttempts) {
                        return delay(attempt * 900).then(() => attemptLaunch(attempt + 1));
                    }

                    // All attempts exhausted - reset state cleanly so next user launch can try again
                    debugSession.state = 'idle';
                    inDebug.tizenDebug = false;
                    inDebug.webDebug = false;
                    inDebug.appDebug = false;
                    inDebug.rwiDebug = false;
                    if (debugSession.watchdogTimer) {
                        clearTimeout(debugSession.watchdogTimer);
                        debugSession.watchdogTimer = null;
                    }
                    const conn = getMainWsConn();
                    if (conn) {
                        conn.send({ type: Events.Error, payload: 'Failed to relaunch app in debug mode via SDB' });
                    }
                });
        };

        attemptLaunch(1);
    }

    function scheduleDebugRelaunch(ws, tvIP) {
        const now = Date.now();
        // Coalesce duplicate ReLaunchInDebug requests within an active relaunch window
        if (
            (debugSession.state === 'relaunching' || debugSession.state === 'attaching') &&
            now - debugSession.startedAt < 12000
        ) {
            logBus.log('DEBUG', 'debug', 'Debug relaunch already in progress, coalescing duplicate request');
            return;
        }

        if (debugSession.relaunchTimer) {
            clearTimeout(debugSession.relaunchTimer);
            debugSession.relaunchTimer = null;
        }
        if (debugSession.watchdogTimer) {
            clearTimeout(debugSession.watchdogTimer);
            debugSession.watchdogTimer = null;
        }

        // Tear down any previous CDP connection first so its disconnect cannot clobber the new session
        startDebugging.closeActiveClient();
        closeActiveDebugSdb();

        debugSession.id += 1;
        const sessionId = debugSession.id;
        debugSession.state = 'relaunching';
        debugSession.startedAt = now;

        // Pre-mark tizenDebug so the newly launched debug app won't race GetDebugStatus and loop
        inDebug.tizenDebug = true;
        inDebug.webDebug = false;
        inDebug.appDebug = false;
        inDebug.rwiDebug = false;

        // Safety watchdog: if debug attach never completes within 30s, reset to idle
        debugSession.watchdogTimer = setTimeout(() => {
            if (debugSession.id === sessionId && debugSession.state !== 'attached') {
                logBus.log('ERROR', 'debug', 'Debug relaunch watchdog expired, resetting session state');
                debugSession.state = 'idle';
                inDebug.tizenDebug = false;
                inDebug.webDebug = false;
                inDebug.appDebug = false;
                inDebug.rwiDebug = false;
                debugSession.watchdogTimer = null;
            }
        }, 30000);

        let triggered = false;
        const triggerLaunch = (delayMs) => {
            if (triggered || sessionId !== debugSession.id) return;
            triggered = true;
            if (debugSession.relaunchTimer) {
                clearTimeout(debugSession.relaunchTimer);
                debugSession.relaunchTimer = null;
            }
            debugSession.relaunchTimer = setTimeout(() => {
                debugSession.relaunchTimer = null;
                launchDebugViaSdb(tvIP, currentModule, sessionId);
            }, delayMs);
        };

        // Best signal: wait until the exiting UI closes its WebSocket, then wait
        // 2500ms for Tizen app teardown. If the old copy is still closing when the
        // debug copy starts, it can close the new copy too.
        if (ws && typeof ws.once === 'function') {
            ws.once('close', () => {
                triggerLaunch(2500);
            });
        }

        // Fallback if WS close frame is delayed or missed
        debugSession.relaunchTimer = setTimeout(() => {
            triggerLaunch(2500);
        }, 3000);
    }

    function drainQueuedEvents(wsConn) {
        while (queuedEvents.length > 0 && wsConn.isOpen()) {
            const event = queuedEvents.shift();
            wsConn.send(event);
        }
    }

    function sendModules(wsConn, modules) {
        if (!Array.isArray(modules)) modules = [];
        lastModulesSignature = modulesSignature(modules);
        const cfg = readConfig();
        const rateLimitedModules = modules.filter(m => m && m.rateLimited).map(m => m.name);
        wsConn.send(wsConn.Event(Events.GetModules, {
            modules,
            defaultModule: cfg.defaultModule || '',
            rateLimitedModules
        }));
    }

    // Push a fresh module list to the open UI only when it changed.
    function pushModulesUpdate(modules) {
        if (!Array.isArray(modules)) return;
        const conn = getMainWsConn();
        if (!conn || !conn.isReady) return;
        if (modulesSignature(modules) === lastModulesSignature) return;
        sendModules(conn, modules);
    }

    wsServer.on('connection', (ws) => {
        logBus.log('DEBUG', 'ws', 'new client connected');
        const wsConn = new Connection(ws);

        ws.on('error', (err) => {
            logBus.log('ERROR', 'ws', 'WebSocket client error: ' + (err && err.message ? err.message : err));
        });

        ws.on('close', () => {
            if (mainWsConn === wsConn) {
                mainWsConn = null;
            }
            if (services.get('wsConn') === wsConn) {
                services.delete('wsConn');
            }
        });

        ws.on('message', (message) => {
            let msg;
            try {
                msg = JSON.parse(message);
            } catch (e) {
                return wsConn.send(wsConn.Event(Events.Error, `Invalid JSON: ${message}`));
            }

            if (!msg || typeof msg !== 'object') {
                return wsConn.send(wsConn.Event(Events.Error, 'Invalid message format.'));
            }

            const { type, payload } = msg;

            switch (type) {
                case Events.AppControlData: {
                    setMainWsConn(wsConn);
                    drainQueuedEvents(wsConn);
                    const pkg = payload && typeof payload.package === 'string' ? payload.package : '';
                    const slashIdx = pkg.indexOf('/');
                    const targetName = slashIdx !== -1 ? pkg.substring(slashIdx + 1) : pkg;

                    const resolveAppControl = (modules) => {
                        const list = Array.isArray(modules) ? modules : [];
                        const found = list.find(m => m.fullName === pkg || m.name === targetName);
                        if (!found) {
                            wsConn.send(wsConn.Event(Events.AppControlData, null));
                            return;
                        }
                        appControlData.module = found;
                        appControlData.args = payload ? payload.args : null;
                        wsConn.send(wsConn.Event(Events.AppControlData, null));
                    };

                    if (Array.isArray(modulesCache)) {
                        resolveAppControl(modulesCache);
                    } else {
                        refreshModules(false).then(resolveAppControl);
                    }
                    break;
                }
                case Events.GetDebugStatus: {
                    setMainWsConn(wsConn);
                    drainQueuedEvents(wsConn);
                    wsConn.send(wsConn.Event(Events.GetDebugStatus, inDebug));
                    break;
                }
                case Events.CanLaunchInDebug: {
                    setMainWsConn(wsConn);
                    refreshCanLaunchInDebugStatus().then((status) => {
                        wsConn.send(wsConn.Event(Events.CanLaunchInDebug, status));
                    });
                    break;
                }
                case Events.ReLaunchInDebug: {
                    setMainWsConn(wsConn);
                    const tvIP = payload && payload.tvIP ? payload.tvIP : '127.0.0.1';
                    scheduleDebugRelaunch(ws, tvIP);
                    // Send ACK so UI knows service received ReLaunchInDebug BEFORE calling exit()
                    wsConn.send(wsConn.Event(Events.ReLaunchInDebug, { ack: true }));
                    break;
                }
                case Events.GetModules: {
                    wsConn.isReady = true;
                    setMainWsConn(wsConn);
                    drainQueuedEvents(wsConn);

                    if (payload) {
                        refreshModules(true).then(modules => {
                            sendModules(wsConn, modules);
                        });
                    } else if (Array.isArray(modulesCache)) {
                        sendModules(wsConn, modulesCache);
                        // Always refresh in the background, even if a boot refresh
                        // already finished. The boot refresh can fail when the TV
                        // network is still coming up; the fresh list is pushed if
                        // it differs from the cached one.
                        refreshModules(false).then(freshModules => {
                            if (wsConn.isOpen() && Array.isArray(freshModules)) {
                                pushModulesUpdate(freshModules);
                            }
                        });
                    } else {
                        refreshModules(false).then(modules => {
                            sendModules(wsConn, modules);
                        });
                    }
                    break;
                }
                case Events.LaunchModule: {
                    setMainWsConn(wsConn);
                    const mdl = payload;
                    if (!mdl || typeof mdl !== 'object') {
                        return wsConn.send(wsConn.Event(Events.Error, 'Invalid module payload.'));
                    }
                    logBus.log('INFO', 'service', 'Launching module', { name: mdl.name, fullName: mdl.fullName });
                    currentModule.fullName = mdl.fullName || '';
                    currentModule.versionedFullName = mdl.versionedFullName || mdl.fullName || '';
                    currentModule.name = mdl.name || '';
                    currentModule.version = mdl.version || '';
                    currentModule.launchId = Date.now();
                    currentModule.appPath = mdl.appPath || '';
                    currentModule.moduleType = mdl.moduleType || '';
                    currentModule.packageType = mdl.packageType || '';
                    currentModule.serviceFile = mdl.serviceFile || '';
                    currentModule.sourceMode = mdl.sourceMode || 'cdn';

                    if (mdl.packageType === 'app') {
                        inDebug.webDebug = false;
                        inDebug.appDebug = false;
                        inDebug.tizenDebug = false;
                        currentModule.mainFile = '';
                        currentModule.evaluateScriptOnDocumentStart = false;
                    } else {
                        currentModule.mainFile = mdl.mainFile || '';
                        currentModule.tizenAppId = mdl.tizenAppId || '';
                        currentModule.evaluateScriptOnDocumentStart = Boolean(mdl.evaluateScriptOnDocumentStart);
                    }

                    if (mdl.serviceFile) {
                        if (services.has(mdl.fullName)) {
                            if (services.get(mdl.fullName).hasCrashed) {
                                services.delete(mdl.fullName);
                                startService(mdl, services);
                            }
                        } else startService(mdl, services);
                    }
                    break;
                }
                case Events.StartService: {
                    const mdl = payload;
                    if (!mdl || !mdl.fullName || !mdl.serviceFile) {
                        break;
                    }
                    if (services.has(mdl.fullName)) {
                        if (services.get(mdl.fullName).hasCrashed) {
                            services.delete(mdl.fullName);
                            startService(mdl, services);
                        }
                    } else startService(mdl, services);
                    break;
                }
                case Events.GetServiceStatuses: {
                    const serviceList = [];
                    services.forEach((value, key) => {
                        if (key === 'wsConn') return;
                        serviceList.push({
                            name: key,
                            hasCrashed: Boolean(value && value.hasCrashed),
                            error: value ? value.error : null
                        });
                    });
                    wsConn.send(wsConn.Event(Events.GetServiceStatuses, serviceList));
                    break;
                }
                case Events.WebApisPath: {
                    if (payload) {
                        setWebApisPath(payload);
                    }
                    break;
                }
                case Events.WebApisCode: {
                    if (payload) {
                        const { setWebApisCode } = require('./utils/debugger.js');
                        setWebApisCode(payload);
                    }
                    break;
                }
                case Events.ModuleAction: {
                    const { action, module, sourceMode } = payload || {};
                    const config = readConfig();

                    switch (action) {
                        case 'add': {
                            const normalizedMode = sourceMode === 'direct' ? 'direct' : 'cdn';
                            const exists = config.modules.some(m => getModuleEntryName(m) === module);
                            if (!exists) {
                                config.modules.push({ name: module, sourceMode: normalizedMode });
                                writeConfig(config);
                            }
                            break;
                        }
                        case 'remove': {
                            const idx = config.modules.findIndex(m => getModuleEntryName(m) === module);
                            if (idx !== -1) {
                                config.modules.splice(idx, 1);
                                // Clear default if it pointed at the removed module
                                if (config.defaultModule === module) config.defaultModule = '';
                                writeConfig(config);
                            }
                            break;
                        }
                        case 'autolaunch': {
                            config.autoLaunchModule = module;
                            writeConfig(config);
                            break;
                        }
                        case 'autolaunchService': {
                            config.autoLaunchServiceList = module;
                            writeConfig(config);
                            break;
                        }
                        case 'setDefault': {
                            config.defaultModule = module;
                            writeConfig(config);
                            break;
                        }
                        case 'clearDefault': {
                            config.defaultModule = '';
                            writeConfig(config);
                            break;
                        }
                    }
                    break;
                }

                case Events.CheckTizenBrewConfig: {
                    if (!existsSync(TB_CONFIG)) {
                        return wsConn.send(wsConn.Event(Events.CheckTizenBrewConfig, { exists: false }));
                    }
                    try {
                        const stats = statSync(TB_CONFIG);
                        const mode = (stats.mode & 0o777).toString(8);

                        // Skip accessSync - it lies on Tizen 5.5 (Smack labels).
                        // Just attempt the read and catch if it actually fails.
                        let configContent = null;
                        let configError = null;
                        try {
                            configContent = JSON.parse(readFileSync(TB_CONFIG, 'utf8'));
                        } catch (e) {
                            configError = e.message;
                        }

                        wsConn.send(wsConn.Event(Events.CheckTizenBrewConfig, {
                            exists: true,
                            readable: configContent !== null,
                            writable: true,
                            attemptedPermissionFix: false,
                            permissionFixApplied: false,
                            modeBefore: mode,
                            mode,
                            size: stats.size,
                            mtime: stats.mtime.toISOString(),
                            config: configContent,
                            parseError: configError
                        }));
                    } catch (e) {
                        wsConn.send(wsConn.Event(Events.CheckTizenBrewConfig, { exists: true, error: e.message }));
                    }
                    break;
                }

                case Events.ResetTizenBrewConfig: {
                    if (!existsSync(TB_CONFIG)) {
                        return wsConn.send(wsConn.Event(Events.ResetTizenBrewConfig, { status: 'notFound' }));
                    }
                    try {
                        unlinkSync(TB_CONFIG);
                        wsConn.send(wsConn.Event(Events.ResetTizenBrewConfig, { status: 'success' }));
                    } catch (e) {
                        wsConn.send(wsConn.Event(Events.ResetTizenBrewConfig, { status: 'error', message: e.message }));
                    }
                    break;
                }

                case Events.GetRemoteLogging: {
                    wsConn.send(wsConn.Event(Events.GetRemoteLogging, readConfig().remoteLogging));
                    break;
                }
                case Events.SetRemoteLogging: {
                    const cfg = readConfig();
                    cfg.remoteLogging = {
                        enabled: !!payload.enabled,
                        ip: String(payload.ip || ''),
                        port: Number(payload.port) || 3030
                    };
                    writeConfig(cfg);
                    remoteLogger.start(cfg.remoteLogging);
                    logBus.log('INFO', 'service', 'Remote logging updated', cfg.remoteLogging);
                    wsConn.send(wsConn.Event(Events.SetRemoteLogging, { ok: true }));
                    break;
                }
                case Events.GetGlobalSourceMode: {
                    const currentMode = readConfig().globalSourceMode || 'cdn';
                    wsConn.send(wsConn.Event(Events.GetGlobalSourceMode, currentMode));
                    break;
                }
                case Events.SetGlobalSourceMode: {
                    const cfg = readConfig();
                    cfg.globalSourceMode = payload === 'direct' ? 'direct' : 'cdn';
                    writeConfig(cfg);
                    logBus.log('INFO', 'service', 'Global source mode updated', { mode: cfg.globalSourceMode });
                    wsConn.send(wsConn.Event(Events.SetGlobalSourceMode, { ok: true, mode: cfg.globalSourceMode }));
                    break;
                }
                case Events.LogEvent: {
                    const { level, source, message } = payload || {};
                    logBus.log(level || 'INFO', source || 'ui', message || '');
                    break;
                }
                case Events.CheckUpdate: {
                    // Does NOT steal mainWsConn so recovery.js can check updates safely
                    let currentVersion = payload && payload.currentVersion;
                    if (!currentVersion) {
                        try {
                            currentVersion = tizen.application.getAppInfo().version;
                        } catch (e) {
                            currentVersion = '0.0.0';
                        }
                    }
                    checkForUpdate(currentVersion)
                        .then(info => {
                            wsConn.send(wsConn.Event(Events.CheckUpdate, info));
                        })
                        .catch(err => {
                            wsConn.send(wsConn.Event(Events.CheckUpdate, {
                                hasUpdate: false,
                                currentVersion,
                                error: err && err.message ? err.message : String(err)
                            }));
                        });
                    break;
                }
                case Events.InstallUpdate: {
                    // Does NOT steal mainWsConn so recovery.js can install updates safely
                    const downloadUrl = payload && payload.downloadUrl;
                    closeActiveDebugSdb();
                    installUpdate(downloadUrl, (stage, detail) => {
                        wsConn.send(wsConn.Event(Events.InstallUpdate, { status: stage, detail: detail || '' }));
                    })
                        .then(output => {
                            wsConn.send(wsConn.Event(Events.InstallUpdate, { status: 'completed', output }));
                        })
                        .catch(err => {
                            wsConn.send(wsConn.Event(Events.InstallUpdate, {
                                status: 'error',
                                error: err && err.message ? err.message : String(err)
                            }));
                        });
                    break;
                }
                case Events.Ready: {
                    wsConn.isReady = true;
                    setMainWsConn(wsConn);
                    drainQueuedEvents(wsConn);
                    break;
                }
                default: {
                    wsConn.send(wsConn.Event(Events.Error, 'Invalid event type.'));
                    break;
                }
            }
        });
    });
};
