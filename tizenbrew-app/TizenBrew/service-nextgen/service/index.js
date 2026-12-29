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
    const { readConfig, writeConfig } = require('./utils/configuration.js');
    const loadModules = require('./utils/moduleLoader.js');
    const startDebugging = require('./utils/debugger.js');
    const startService = require('./utils/serviceLauncher.js');
    const { fetchModuleFile, normalizeModuleName } = require('./utils/moduleUrl.js');
    const { checkForUpdate, installUpdate } = require('./utils/selfUpdater.js');
    const { SDB_HOST, SDB_PORT, SimpleSdbClient, delay } = require('./utils/sdbClient.js');
    const { Connection, Events } = require('./utils/wsCommunication.js');
    const logBus = require('./utils/logBus.js');

    let WebSocket;
    if (process.version === 'v4.4.3') {
        WebSocket = require('ws-old');
    } else {
        WebSocket = require('ws-new');
    }

    const app = express();
    let deviceIP = '127.0.0.1';
    let isTizen3 = false;
    try {
        const platformVersion = tizen.systeminfo.getCapability('http://tizen.org/feature/platform.version');
        isTizen3 = typeof platformVersion === 'string' && platformVersion.indexOf('3.0') === 0;
    } catch (e) {}

    try {
        const appInfo = tizen.application.getAppInfo();
        logBus.log('INFO', 'service', 'TizenBrew service started | version=' + ((appInfo && appInfo.version) || '?') + ' | tizen3=' + isTizen3);
    } catch (e) {
        logBus.log('INFO', 'service', 'TizenBrew service started');
    }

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

            const moduleFilePath = req.url.replace(`/module/${encodedModuleName}/`, '');
            fetchModuleFile(moduleName, moduleFilePath, 12000)
                .then(fetchRes => {
                    res.setHeader('Access-Control-Allow-Origin', '*');
                    const ext = path.basename(moduleFilePath).split('.').slice(-1)[0].split('?')[0];
                    if (ext) {
                        try {
                            res.type(ext);
                        } catch (e) {}
                    }
                    return fetchRes.body.pipe(res);
                })
                .catch(() => {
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

    function setMainWsConn(wsConn) {
        mainWsConn = wsConn;
    }

    // Push each new log entry to the open TizenBrew app, so the Logs page updates live.
    logBus.subscribe((entry) => {
        const conn = getMainWsConn();
        if (conn && conn.isReady) {
            conn.send(conn.Event(Events.LogEntry, { entry }));
        }
    });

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
                let devInfo = null;
                if (dev) {
                    devInfo = {
                        name: dev.name,
                        modelName: dev.modelName,
                        model: dev.model,
                        version: dev.version,
                        firmwareVersion: dev.firmwareVersion,
                        developerMode: dev.developerMode,
                        developerIP: dev.developerIP
                    };
                }
                logBus.log('DEBUG', 'debug', '8001 status | canLaunchInDebug=' + canLaunchInDebug + ' | device=' + JSON.stringify(devInfo));
                return canLaunchInDebug;
            })
            .catch(err => {
                canLaunchInDebug = false;
                logBus.log('WARN', 'debug', '8001 status check failed: ' + (err && err.message ? err.message : err));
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
        fullName: '',
        name: '',
        version: '',
        launchId: 0,
        appPath: '',
        moduleType: '',
        packageType: '',
        serviceFile: '',
        mainFile: '',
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
            m.isBroken ? '1' : '0'
        ].join('|')).join(';;');
    }

    function launchAutoStartServices(modules) {
        if (!Array.isArray(modules)) return;

        const serviceModuleList = normalizeServiceAutoLaunchList(readConfig().autoLaunchServiceList);
        if (serviceModuleList.length === 0) return;
        serviceModuleList.forEach(moduleId => {
            const service = modules.find(m => (m.fullName === moduleId || m.name === moduleId) && m.serviceFile);
            if (!service || !service.serviceFile || service.isBroken) return;
            startService(service, services);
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
        console.error('Some modules failed to load, retry ' + modulesRetryAttempt + '/6 in ' + delayMs + 'ms');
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
                const brokenCount = Array.isArray(modules) ? modules.filter(m => m && m.isBroken).length : 0;
                logBus.log(brokenCount > 0 ? 'WARN' : 'INFO', 'modules',
                    'Modules loaded: ' + (Array.isArray(modules) ? modules.length : 0) +
                    (brokenCount > 0 ? ' | broken=' + brokenCount : '') +
                    ' | ' + (Array.isArray(modules) ? modules.map(m => (m.appName || m.name || '?') + '@' + (m.version || '?') + (m.isBroken ? '(broken)' : '')).join(', ') : ''));
                launchAutoStartServices(modules);
                scheduleModulesRetry(modules);
                pushModulesUpdate(modules);
                return modules;
            })
            .catch(err => {
                console.error('loadModules failed:', err && err.message ? err.message : err);
                logBus.log('ERROR', 'modules', 'loadModules failed: ' + (err && err.message ? err.message : err));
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
            logBus.log('INFO', 'sdb', 'SDB connect ' + SDB_HOST + ':' + SDB_PORT + ' (try ' + attempt + '/' + maxAttempts + ') to launch ' + appId + ' in debug mode');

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

                    console.log(`SDB debug launched ${appId} on port ${result.port}`);
                    logBus.log('INFO', 'sdb', 'SDB debug launch OK | app=' + appId + ' | debug port=' + result.port + ' | deviceIP=' + deviceIP);
                    debugSession.state = 'attaching';
                    startDebugging({
                        port: result.port,
                        ip: deviceIP,
                        mdl: mdl,
                        inDebug: inDebug,
                        appControlData: appControlData,
                        debugSession: debugSession,
                        getMainWsConn: getMainWsConn,
                        isAnotherApp: false,
                        sessionId: sessionId
                    });
                })
                .catch(err => {
                    sdb.close();
                    if (activeDebugSdb === sdb) {
                        activeDebugSdb = null;
                    }
                    if (sessionId !== debugSession.id) {
                        return;
                    }
                    console.error(`SDB debug launch attempt ${attempt}/${maxAttempts} failed:`, err && err.message ? err.message : err);
                    logBus.log('WARN', 'sdb', 'SDB debug launch try ' + attempt + '/' + maxAttempts + ' failed: ' + (err && err.message ? err.message : err));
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
                    // Open TizenBrew again in normal mode so the TV does not sit on an empty screen.
                    logBus.log('ERROR', 'sdb', 'All SDB debug launches failed; reopening TizenBrew in normal mode');
                    try {
                        tizen.application.launch(
                            appId,
                            () => logBus.log('INFO', 'service', 'TizenBrew reopened in normal mode'),
                            (e) => logBus.log('ERROR', 'service', 'Failed to reopen TizenBrew: ' + (e && e.message ? e.message : e))
                        );
                    } catch (e) {
                        console.error('Failed to reopen TizenBrew after debug relaunch failure:', e && e.message ? e.message : e);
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
            console.log('Debug relaunch already in progress, coalescing duplicate request');
            logBus.log('DEBUG', 'debug', 'Duplicate debug relaunch request ignored (one is already in progress)');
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
        logBus.log('INFO', 'debug', 'Debug relaunch scheduled | session=' + sessionId + ' | tvIP=' + tvIP + ' | currentModule=' + (currentModule.fullName || 'none'));

        // Pre-mark tizenDebug so the newly launched debug app won't race GetDebugStatus and loop
        inDebug.tizenDebug = true;
        inDebug.webDebug = false;
        inDebug.appDebug = false;
        inDebug.rwiDebug = false;

        // Safety watchdog: if debug attach never completes within 30s, reset to idle
        debugSession.watchdogTimer = setTimeout(() => {
            if (debugSession.id === sessionId && debugSession.state !== 'attached') {
                console.error('Debug relaunch watchdog expired, resetting session state');
                logBus.log('ERROR', 'debug', 'Debug relaunch watchdog expired after 30s (debug attach did not finish)');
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
        wsConn.send(wsConn.Event(Events.GetModules, modules));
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
        const wsConn = new Connection(ws);
        logBus.log('DEBUG', 'ws', 'UI WebSocket connected');

        ws.on('error', (err) => {
            console.error('WebSocket client error:', err && err.message ? err.message : err);
            logBus.log('WARN', 'ws', 'WebSocket client error: ' + (err && err.message ? err.message : err));
        });

        ws.on('close', () => {
            logBus.log('DEBUG', 'ws', 'UI WebSocket closed');
            if (mainWsConn === wsConn) {
                mainWsConn = null;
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
                            wsConn.send(wsConn.Event(Events.Error, 'App Control module not found.'));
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
                    wsConn.send(wsConn.Event(Events.LogEntry, { entries: logBus.getLogs() }));
                    break;
                }
                case Events.CanLaunchInDebug: {
                    setMainWsConn(wsConn);
                    logBus.log('INFO', 'debug', 'CanLaunchInDebug requested by app');
                    refreshCanLaunchInDebugStatus().then((status) => {
                        logBus.log('INFO', 'debug', 'CanLaunchInDebug result: ' + status);
                        wsConn.send(wsConn.Event(Events.CanLaunchInDebug, status));
                    });
                    break;
                }
                case Events.ReLaunchInDebug: {
                    setMainWsConn(wsConn);
                    const tvIP = payload && payload.tvIP ? payload.tvIP : '127.0.0.1';
                    logBus.log('INFO', 'debug', 'ReLaunchInDebug requested by app | tvIP=' + tvIP);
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

                    currentModule.fullName = mdl.fullName || '';
                    currentModule.name = mdl.name || '';
                    currentModule.version = mdl.version || '';
                    currentModule.launchId = Date.now();
                    currentModule.appPath = mdl.appPath || '';
                    currentModule.moduleType = mdl.moduleType || '';
                    currentModule.packageType = mdl.packageType || '';
                    currentModule.serviceFile = mdl.serviceFile || '';
                    logBus.log('INFO', 'service', 'LaunchModule | ' + (mdl.fullName || '?') + ' | name=' + (mdl.name || '?') + ' | version=' + (mdl.version || '?') + ' | type=' + (mdl.packageType || '?') + ' | main=' + (mdl.mainFile || 'none') + ' | url=' + (mdl.appPath || 'none'));

                    if (mdl.packageType === 'app') {
                        currentModule.mainFile = '';
                        currentModule.evaluateScriptOnDocumentStart = false;
                        inDebug.webDebug = false;
                        inDebug.appDebug = false;
                        inDebug.tizenDebug = false;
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
                        } else {
                            startService(mdl, services);
                        }
                    }

                    if (currentModule.evaluateScriptOnDocumentStart && currentModule.packageType === 'mods') {
                        startDebugging.prepareDocumentStartModule(currentModule, getMainWsConn, debugSession);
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
                    } else {
                        startService(mdl, services);
                    }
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
                case Events.ModuleAction: {
                    const action = payload && payload.action;
                    const module = payload && payload.module;

                    const config = readConfig();
                    switch (action) {
                        case 'add': {
                            const normalized = normalizeModuleName(module);
                            if (normalized && config.modules.map(normalizeModuleName).indexOf(normalized) === -1) {
                                config.modules.push(normalized);
                                writeConfig(config);
                                console.log('Module added:', normalized);
                            }
                            break;
                        }
                        case 'remove': {
                            const normalized = normalizeModuleName(module) || module;
                            const index = config.modules.map(normalizeModuleName).indexOf(normalized);
                            if (index !== -1) {
                                config.modules.splice(index, 1);
                                writeConfig(config);
                            }
                            break;
                        }
                        case 'autolaunch': {
                            config.autoLaunchModule = typeof module === 'string' ? module : '';
                            writeConfig(config);
                            break;
                        }
                        case 'autolaunchService': {
                            config.autoLaunchServiceList = normalizeServiceAutoLaunchList(module);
                            writeConfig(config);
                            break;
                        }
                    }
                    break;
                }
                case Events.Ready: {
                    wsConn.isReady = true;
                    setMainWsConn(wsConn);
                    drainQueuedEvents(wsConn);
                    wsConn.send(wsConn.Event(Events.LogEntry, { entries: logBus.getLogs() }));
                    break;
                }
                case Events.CheckUpdate: {
                    // Note: Does NOT steal mainWsConn so recovery.js can check updates safely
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
                    // Note: Does NOT steal mainWsConn so recovery.js can install updates safely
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
                default: {
                    wsConn.send(wsConn.Event(Events.Error, 'Invalid event type.'));
                    break;
                }
            }
        });
    });
};
