"use strict";

const CDP = require('chrome-remote-interface');
const fetch = require('node-fetch');
const { Events } = require('./wsCommunication.js');
const { readConfig } = require('./configuration.js');
const { isGitHubModule, fetchModuleFile } = require('./moduleUrl.js');
const logBus = require('./logBus.js');

const modulesCache = new Map();
let activeCdpClient = null;
let activeCdpSessionId = 0;

function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function clearModulesCache(fullName) {
    if (fullName) {
        modulesCache.delete(fullName);
    } else {
        modulesCache.clear();
    }
}

function isValidHostIp(ip) {
    return typeof ip === 'string' && ip.length > 0 && ip !== '0.0.0.0' && ip !== 'null' && ip !== 'undefined';
}

function closeActiveClient() {
    if (activeCdpClient) {
        const old = activeCdpClient;
        activeCdpClient = null;
        try {
            old.close();
        } catch (e) {}
    }
}

function getActiveClient() {
    return activeCdpClient;
}

function getModuleScript(mdl) {
    if (!mdl || !mdl.fullName || !mdl.mainFile) {
        return Promise.reject(new Error('Invalid module script metadata'));
    }

    const cached = modulesCache.get(mdl.fullName);
    const hasFreshVersionCache = cached && cached.version === (mdl.version || '') && !isGitHubModule(mdl.fullName);
    if (hasFreshVersionCache) {
        return Promise.resolve(cached.code);
    }

    if (cached && cached.launchId && cached.launchId === mdl.launchId) {
        return Promise.resolve(cached.code);
    }

    return fetchModuleFile(mdl.fullName, mdl.mainFile, 10000)
        .then(res => res.text())
        .then(modFile => {
            modulesCache.set(mdl.fullName, {
                version: mdl.version || '',
                launchId: mdl.launchId || 0,
                code: modFile
            });
            return modFile;
        })
        .catch(err => {
            if (cached && cached.code) {
                return cached.code;
            }
            throw err;
        });
}

function addDocumentStartScript(client, code) {
    if (!client || !client.Page) {
        return Promise.reject(new Error('CDP Page domain unavailable'));
    }

    const tryLegacy = () => {
        if (typeof client.Page.addScriptToEvaluateOnLoad === 'function') {
            return client.Page.addScriptToEvaluateOnLoad({ scriptSource: code });
        }
        return Promise.reject(new Error('No document-start script API available'));
    };

    if (typeof client.Page.addScriptToEvaluateOnNewDocument === 'function') {
        return Promise.resolve()
            .then(() => client.Page.addScriptToEvaluateOnNewDocument({ source: code }))
            .catch(() => tryLegacy());
    }

    return tryLegacy();
}

function prepareDocumentStartModule(mdl, getMainWsConn, debugSession) {
    if (!mdl || !mdl.fullName || !mdl.evaluateScriptOnDocumentStart) {
        return;
    }

    const client = activeCdpClient;
    const sendLaunch = () => {
        sendClientInformation(
            getMainWsConn,
            { type: Events.LaunchModule, payload: mdl.fullName },
            debugSession ? debugSession.id : activeCdpSessionId,
            debugSession
        );
    };

    if (!client) {
        sendLaunch();
        return;
    }

    getModuleScript(mdl)
        .then(modFile => {
            logBus.log('INFO', 'debug', 'Document-start script ready for ' + mdl.fullName + ' (' + modFile.length + ' bytes)');
            return addDocumentStartScript(client, modFile);
        })
        .then(() => {
            sendLaunch();
        })
        .catch(err => {
            console.error('Failed to prepare document-start script:', err && err.message ? err.message : err);
            logBus.log('ERROR', 'debug', 'Document-start script failed for ' + mdl.fullName + ': ' + (err && err.message ? err.message : err));
            const alertExpr = `alert("Failed to load module: '${mdl.fullName}'. Please relaunch TizenBrew to try again.")`;
            addDocumentStartScript(client, alertExpr).catch(() => {});
            sendLaunch();
        });
}

function resetModuleState(mdl) {
    if (!mdl) return;
    mdl.fullName = '';
    mdl.name = '';
    mdl.version = '';
    mdl.launchId = 0;
    mdl.appPath = '';
    mdl.moduleType = '';
    mdl.packageType = '';
    mdl.serviceFile = '';
    mdl.mainFile = '';
    mdl.evaluateScriptOnDocumentStart = false;
}

function sendClientInformation(getMainWsConn, data, sessionId, debugSession, retries) {
    const attempt = retries || 0;
    if (debugSession && sessionId && sessionId !== debugSession.id) {
        return;
    }

    const clientConnection = typeof getMainWsConn === 'function' ? getMainWsConn() : null;
    if (!clientConnection || !clientConnection.isOpen() || !clientConnection.isReady) {
        if (attempt >= 600) {
            console.error('Timed out waiting for main UI WebSocket to become ready');
            return;
        }
        setTimeout(() => {
            sendClientInformation(getMainWsConn, data, sessionId, debugSession, attempt + 1);
        }, 50);
        return;
    }

    setTimeout(() => {
        if (debugSession && sessionId && sessionId !== debugSession.id) {
            return;
        }
        const liveConn = typeof getMainWsConn === 'function' ? getMainWsConn() : null;
        if (liveConn && liveConn.isOpen()) {
            liveConn.send(data);
        }
    }, 60);
}

function startDebugging(options, attempts) {
    const {
        port,
        ip,
        mdl,
        inDebug,
        appControlData,
        debugSession,
        getMainWsConn,
        isAnotherApp,
        sessionId
    } = options;

    const currentAttempt = attempts || 1;
    const maxAttempts = 30;

    // Abort if a newer debug launch session has superseded this one
    if (!isAnotherApp && debugSession && sessionId && sessionId !== debugSession.id) {
        return;
    }

    if (!isAnotherApp) {
        inDebug.tizenDebug = true;
    }

    // Alternate between tvIP and 127.0.0.1 if tvIP fails to connect
    const primaryHost = isValidHostIp(ip) ? ip : '127.0.0.1';
    const targetHost = (primaryHost !== '127.0.0.1' && currentAttempt % 2 === 0) ? '127.0.0.1' : primaryHost;

    const scheduleRetry = (err) => {
        if (!isAnotherApp && debugSession && sessionId && sessionId !== debugSession.id) {
            return;
        }

        const retryErrText = err && err.message ? err.message : String(err);
        if (currentAttempt === 1 || currentAttempt % 10 === 0) {
            logBus.log('WARN', 'debug', 'CDP connect try ' + currentAttempt + '/' + maxAttempts + ' failed at ' + targetHost + ':' + port + ': ' + retryErrText);
        }

        if (currentAttempt >= maxAttempts) {
            console.error('CDP failed after max attempts:', err && err.message ? err.message : err);
            logBus.log('ERROR', 'debug', 'CDP failed after ' + maxAttempts + ' tries at ' + targetHost + ':' + port + ': ' + retryErrText);
            if (!isAnotherApp) {
                inDebug.tizenDebug = false;
                inDebug.webDebug = false;
                inDebug.appDebug = false;
                inDebug.rwiDebug = false;
                if (debugSession && debugSession.id === sessionId) {
                    debugSession.state = 'idle';
                    if (debugSession.watchdogTimer) {
                        clearTimeout(debugSession.watchdogTimer);
                        debugSession.watchdogTimer = null;
                    }
                }
                const conn = typeof getMainWsConn === 'function' ? getMainWsConn() : null;
                if (conn && conn.isOpen()) {
                    conn.send({ type: Events.Error, payload: 'Failed to connect to the debugger' });
                }
            }
            return;
        }

        const retryDelay = currentAttempt <= 10 ? 250 : 400;
        setTimeout(() => startDebugging(options, currentAttempt + 1), retryDelay);
    };

    try {
        CDP({ port, host: targetHost, local: true }, (client) => {
            if (!isAnotherApp && debugSession && sessionId && sessionId !== debugSession.id) {
                try {
                    client.close();
                } catch (e) {}
                return;
            }

            if (!isAnotherApp) {
                closeActiveClient();
                activeCdpClient = client;
                activeCdpSessionId = sessionId || 0;
                if (debugSession) {
                    debugSession.state = 'attached';
                    if (debugSession.watchdogTimer) {
                        clearTimeout(debugSession.watchdogTimer);
                        debugSession.watchdogTimer = null;
                    }
                }
                logBus.log('INFO', 'debug', 'CDP attached ' + targetHost + ':' + port + ' | session=' + (sessionId || 0) + ' | module=' + ((mdl && mdl.fullName) || 'none') + ' | mainFile=' + ((mdl && mdl.mainFile) || '') + ' | docStart=' + Boolean(mdl && mdl.evaluateScriptOnDocumentStart));
            }

            try {
                const rtRes = client.Runtime.enable();
                if (rtRes && typeof rtRes.catch === 'function') rtRes.catch(() => {});
            } catch (e) {}

            try {
                if (client.Page && typeof client.Page.enable === 'function') {
                    const pgRes = client.Page.enable();
                    if (pgRes && typeof pgRes.catch === 'function') pgRes.catch(() => {});
                }
            } catch (e) {}

            let injectionDone = false;
            let injectionFailed = false;
            let injectionPending = false;
            let injectedLaunchId = 0;
            let injectionAttempts = 0;
            let fallbackTimer = null;
            let mainContextId = null;
            let lastProbeLogAt = 0;
            const debugLog = (level, message) => logBus.log(level, 'debug', message);

            const resetInjectionForNewLaunch = () => {
                const launchId = mdl.launchId || 0;
                if ((injectionDone || injectionFailed) && injectedLaunchId !== launchId) {
                    injectionDone = false;
                    injectionFailed = false;
                    injectionAttempts = 0;
                    injectedLaunchId = 0;
                }
            };

            const isInjectionContext = (ctx) => {
                if (!ctx || typeof ctx.id === 'undefined') return false;
                const aux = ctx.auxData || {};
                if (aux.isDefault === false) return false;
                return true;
            };

            const evaluateInPage = (expression, contextId, returnByValue) => {
                const run = (ctxId) => {
                    const params = { expression: expression };
                    if (returnByValue) params.returnByValue = true;
                    if (typeof ctxId === 'number' && ctxId >= 0) params.contextId = ctxId;
                    return Promise.resolve().then(() => client.Runtime.evaluate(params));
                };
                const ctxId = (typeof contextId === 'number') ? contextId : mainContextId;
                return run(ctxId).catch(err => {
                    const msg = err && err.message ? err.message : String(err);
                    // The page navigated and the old context is gone. Use the
                    // current default context instead.
                    if (ctxId !== null && /context/i.test(msg)) {
                        if (mainContextId === ctxId) mainContextId = null;
                        return run(null);
                    }
                    throw err;
                });
            };

            const PAGE_PROBE = "(function(){try{"
                + "var np=false;try{np=String(JSON.parse).indexOf('[native code]')!==-1;}catch(e){}"
                + "return JSON.stringify({"
                + "href:String(location.href),"
                + "ready:String(document.readyState||''),"
                + "head:!!document.head,"
                + "body:!!document.body,"
                + "injected:!!window.__tbInjected,"
                + "loaded:!!window.__tbScriptLoaded,"
                + "nativeParse:np"
                + "});}catch(e){return '';}})()";

            const probePage = (contextId) => evaluateInPage(PAGE_PROBE, contextId, true)
                .then(res => {
                    const raw = res && res.result && res.result.value;
                    if (!raw) return null;
                    try {
                        return JSON.parse(String(raw));
                    } catch (e) {
                        return null;
                    }
                });

            const resetPageInjectionFlags = (contextId) => {
                evaluateInPage("try{window.__tbInjected=false;window.__tbScriptLoaded=false;}catch(e){}", contextId, false)
                    .catch(() => {});
            };

            const showLoadFailedOverlay = (contextId, message) => {
                logBus.log('ERROR', 'debug', 'Overlay: ' + message);
                const textLiteral = JSON.stringify(String(message || 'Module did not load.'));
                const expression = "(function(){try{"
                    + "var id='tb-module-error-overlay';if(document.getElementById(id))return;"
                    + "var d=document.createElement('div');d.id=id;"
                    + "d.style.cssText='position:fixed;top:0;left:0;right:0;bottom:0;z-index:2147483647;background:#0b1222;color:#f8fafc;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;padding:60px;font-family:sans-serif;';"
                    + "var h=document.createElement('div');h.textContent='TizenBrew: module did not load';h.style.cssText='font-size:32px;font-weight:700;margin-bottom:18px;';"
                    + "var p=document.createElement('div');p.textContent=" + textLiteral + ";p.style.cssText='font-size:20px;color:#fda4af;margin-bottom:24px;max-width:80%;word-break:break-word;';"
                    + "var b=document.createElement('div');b.textContent='Press BACK to return.';b.style.cssText='font-size:18px;color:#94a3b8;';"
                    + "d.appendChild(h);d.appendChild(p);d.appendChild(b);"
                    + "(document.body||document.documentElement).appendChild(d);"
                    + "}catch(e){}})()";
                evaluateInPage(expression, contextId, false).catch(() => {});
            };

            // Wait for the page DOM, then run the module script. Running it
            // inside the page before the DOM exists makes some scripts throw
            // and stops them before their changes apply.
            const injectModuleScript = (contextId) => {
                if (!mdl || mdl.name === '' || mdl.packageType !== 'mods' || !mdl.mainFile) return;
                if (mdl.evaluateScriptOnDocumentStart) return;
                resetInjectionForNewLaunch();
                if (injectionDone || injectionPending || injectionFailed) return;
                if (!isAnotherApp && debugSession && sessionId && sessionId !== debugSession.id) return;
                if (!isAnotherApp && client !== activeCdpClient) return;
                injectionPending = true;

                probePage(contextId)
                    .then(page => {
                        const probeNow = Date.now();
                        if (probeNow - lastProbeLogAt > 2500) {
                            lastProbeLogAt = probeNow;
                            debugLog('DEBUG', 'Probe | ' + (page ? JSON.stringify(page) : 'null'));
                        }
                        if (!page || !page.href || page.href.indexOf('http') !== 0) {
                            injectionPending = false;
                            return;
                        }
                        if (page.loaded) {
                            injectionPending = false;
                            injectionDone = true;
                            injectedLaunchId = mdl.launchId || 0;
                            return;
                        }
                        // The YouTube TV page is still building its DOM. Try again later.
                        if (!page.head) {
                            injectionPending = false;
                            return;
                        }
                        if (!isAnotherApp && debugSession && sessionId && sessionId !== debugSession.id) {
                            injectionPending = false;
                            return;
                        }
                        if (!isAnotherApp && client !== activeCdpClient) {
                            injectionPending = false;
                            return;
                        }

                        debugLog('INFO', 'Injecting ' + mdl.fullName + ' (try ' + (injectionAttempts + 1) + ') | href=' + page.href + ' | ready=' + page.ready + ' | head=' + page.head + ' | body=' + page.body);

                        return getModuleScript(mdl)
                            .then(modFile => {
                                debugLog('INFO', 'Module script loaded (' + modFile.length + ' bytes) for ' + mdl.fullName);
                                if (!isAnotherApp && debugSession && sessionId && sessionId !== debugSession.id) {
                                    injectionPending = false;
                                    return;
                                }
                                if (!isAnotherApp && client !== activeCdpClient) {
                                    injectionPending = false;
                                    return;
                                }
                                // Evaluate the script as it is. Do NOT wrap it in a new
                                // function: that changes its scope and can stop a mod
                                // (for example TizenTube) from applying its changes.
                                return evaluateInPage('window.__tbInjected=true;', contextId, false)
                                    .then(() => evaluateInPage(modFile + '\n;window.__tbScriptLoaded=true;', contextId, false))
                                    .then(evalRes => {
                                        if (evalRes && evalRes.exceptionDetails) {
                                            const ex = evalRes.exceptionDetails;
                                            const exText = (ex.exception && (ex.exception.description || ex.exception.value)) || ex.text || 'Script error';
                                            throw new Error(exText);
                                        }
                                        debugLog('INFO', 'Script evaluated; verifying startup...');
                                        return delay(600).then(() => probePage(contextId)).then(after => {
                                            // TizenTube patches JSON.parse when it starts. If the
                                            // script stopped before that, try again.
                                            const ok = Boolean(after && (after.loaded || !after.nativeParse));
                                            debugLog(ok ? 'INFO' : 'WARN', 'Verify | ' + JSON.stringify(after) + ' | evalSubtype=' + (evalRes && evalRes.result && evalRes.result.subtype));
                                            if (!after || (!after.loaded && after.nativeParse)) {
                                                throw new Error('Module script stopped before it started');
                                            }
                                            injectionDone = true;
                                            injectedLaunchId = mdl.launchId || 0;
                                            injectionPending = false;
                                            injectionAttempts = 0;
                                            debugLog('INFO', 'Module script started OK: ' + mdl.fullName);
                                        });
                                    });
                            });
                    })
                    .catch(err => {
                        injectionPending = false;
                        if (injectionDone || injectionFailed) return;
                        resetPageInjectionFlags(contextId);
                        const errText = err && err.message ? err.message : String(err);
                        console.error('Failed to inject module script:', errText);
                        injectionAttempts += 1;
                        debugLog('WARN', 'Injection try ' + injectionAttempts + '/4 failed for ' + mdl.fullName + ': ' + errText);
                        if (injectionAttempts < 4) {
                            // The page may still be loading. The timer below tries again.
                            return;
                        }
                        injectionFailed = true;
                        debugLog('ERROR', 'Module injection failed after 4 tries: ' + errText);
                        showLoadFailedOverlay(contextId, `Failed to load ${mdl.fullName}: ${errText}. Check the TV network and relaunch TizenBrew.`);
                    });
            };

            client.on('Runtime.executionContextCreated', (msg) => {
                const ctx = msg && msg.context;
                if (!isInjectionContext(ctx)) return;
                mainContextId = ctx.id;
                debugLog('DEBUG', 'Page context created | id=' + ctx.id + ' | name=' + (ctx.name || '') + ' | origin=' + (ctx.origin || ''));
                // Do not run the module script at once. Wait until the page has
                // started to build its DOM, then inject into this context.
                if (mdl && mdl.name !== '' && mdl.packageType === 'mods' && !mdl.evaluateScriptOnDocumentStart) {
                    setTimeout(() => {
                        if (!isAnotherApp && client !== activeCdpClient) return;
                        injectModuleScript(ctx.id);
                    }, 800);
                }
            });

            client.on('Runtime.executionContextsCleared', () => {
                mainContextId = null;
                debugLog('DEBUG', 'Page contexts cleared (page navigation)');
            });

            // Fallback: if the page context was created before CDP attached, or the
            // context event was missed, inject into the current page once its DOM
            // is ready. Do not check the hostname: YouTube can redirect to another
            // host (for example a consent page), and the script must still run.
            fallbackTimer = setInterval(() => {
                if (!mdl || mdl.name === '' || mdl.packageType !== 'mods' || !mdl.mainFile) return;
                if (mdl.evaluateScriptOnDocumentStart) return;
                if (!isAnotherApp && debugSession && sessionId && sessionId !== debugSession.id) return;
                resetInjectionForNewLaunch();
                if (injectionDone || injectionFailed || injectionPending) return;
                probePage().then(page => {
                    if (!page || !page.href || page.href.indexOf('http') !== 0) return;
                    if (page.loaded) {
                        injectionDone = true;
                        injectedLaunchId = mdl.launchId || 0;
                        return;
                    }
                    if (!page.head) return;
                    injectModuleScript();
                }).catch(() => {});
            }, 1000);

            client.on('disconnect', () => {
                if (fallbackTimer) {
                    clearInterval(fallbackTimer);
                    fallbackTimer = null;
                }
                debugLog('INFO', 'CDP disconnected | session=' + (sessionId || 0));
                if (isAnotherApp) return;

                if (activeCdpClient === client) {
                    activeCdpClient = null;
                }

                // CRITICAL: Do NOT clobber state if a newer debug session has already started!
                if (debugSession && sessionId && sessionId !== debugSession.id) {
                    return;
                }

                inDebug.tizenDebug = false;
                inDebug.webDebug = false;
                inDebug.appDebug = false;
                inDebug.rwiDebug = false;
                if (debugSession) {
                    debugSession.state = 'idle';
                }

                resetModuleState(mdl);
            });

            if (!isAnotherApp) {
                inDebug.tizenDebug = true;
                inDebug.webDebug = true;
                inDebug.appDebug = true;

                if (appControlData && appControlData.module) {
                    const payload = {
                        type: 'appControl',
                        module: appControlData.module,
                        args: appControlData.args
                    };
                    // Clear shared appControlData properly so subsequent launches don't replay it
                    appControlData.module = null;
                    appControlData.args = null;
                    sendClientInformation(
                        getMainWsConn,
                        { type: Events.CanLaunchModules, payload },
                        sessionId,
                        debugSession
                    );
                } else {
                    const config = readConfig();
                    if (config.autoLaunchModule) {
                        sendClientInformation(
                            getMainWsConn,
                            {
                                type: Events.CanLaunchModules,
                                payload: {
                                    type: 'autolaunch',
                                    module: config.autoLaunchModule
                                }
                            },
                            sessionId,
                            debugSession
                        );
                    } else {
                        sendClientInformation(
                            getMainWsConn,
                            { type: Events.CanLaunchModules, payload: null },
                            sessionId,
                            debugSession
                        );
                    }
                }
            }
        }).on('error', (err) => {
            scheduleRetry(err);
        });
    } catch (e) {
        scheduleRetry(e);
    }
}

startDebugging.clearModulesCache = clearModulesCache;
startDebugging.prepareDocumentStartModule = prepareDocumentStartModule;
startDebugging.closeActiveClient = closeActiveClient;
startDebugging.getActiveClient = getActiveClient;

module.exports = startDebugging;
