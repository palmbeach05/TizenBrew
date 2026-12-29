"use strict";

const CDP = require('chrome-remote-interface');
const fetch = require('node-fetch');
const { Events } = require('./wsCommunication.js');
const { readConfig } = require('./configuration.js');
const { isGitHubModule, fetchModuleFile } = require('./moduleUrl.js');

const modulesCache = new Map();
let activeCdpClient = null;
let activeCdpSessionId = 0;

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
        .then(modFile => addDocumentStartScript(client, modFile))
        .then(() => {
            sendLaunch();
        })
        .catch(err => {
            console.error('Failed to prepare document-start script:', err && err.message ? err.message : err);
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

        if (currentAttempt >= maxAttempts) {
            console.error('CDP failed after max attempts:', err && err.message ? err.message : err);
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
                const aux = ctx.auxData;
                if (aux && aux.isDefault === false) return false;
                return true;
            };

            const showLoadFailedOverlay = (contextId, message) => {
                const textLiteral = JSON.stringify(String(message || 'Module did not load.'));
                const expression = "(function(){try{"
                    + "var id='tb-module-error-overlay';if(document.getElementById(id))return;"
                    + "var d=document.createElement('div');d.id=id;"
                    + "d.style.cssText='position:fixed;top:0;left:0;right:0;bottom:0;z-index:2147483647;background:#0b1222;color:#f8fafc;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;padding:60px;font-family:sans-serif;';"
                    + "var h=document.createElement('div');h.textContent='TizenBrew: module did not load';h.style.cssText='font-size:32px;font-weight:700;margin-bottom:18px;';"
                    + "var p=document.createElement('div');p.textContent=" + textLiteral + ";p.style.cssText='font-size:20px;color:#fda4af;margin-bottom:24px;max-width:80%;word-break:break-word;';"
                    + "var b=document.createElement('div');b.textContent='Press BACK to return.';b.style.cssText='font-size:18px;color:#94a3b8;';"
                    + "d.appendChild(h);d.appendChild(p);d.appendChild(b);"
                    + "document.body.appendChild(d);"
                    + "}catch(e){}})()";
                const params = { expression: expression };
                if (typeof contextId !== 'undefined' && contextId !== null) params.contextId = contextId;
                const evalRes = client.Runtime.evaluate(params);
                if (evalRes && typeof evalRes.catch === 'function') evalRes.catch(() => {});
            };

            const injectModuleScript = (contextId) => {
                if (!mdl || mdl.name === '' || mdl.packageType !== 'mods' || !mdl.mainFile) return;
                if (mdl.evaluateScriptOnDocumentStart) return;
                resetInjectionForNewLaunch();
                if (injectionDone || injectionPending || injectionFailed) return;
                if (!isAnotherApp && debugSession && sessionId && sessionId !== debugSession.id) return;
                if (!isAnotherApp && client !== activeCdpClient) return;
                injectionPending = true;

                getModuleScript(mdl)
                    .then(modFile => {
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
                        const params = { expression: modFile };
                        if (typeof contextId !== 'undefined' && contextId !== null) params.contextId = contextId;
                        return client.Runtime.evaluate(params).then(evalRes => {
                            if (evalRes && evalRes.exceptionDetails) {
                                throw new Error((evalRes.exceptionDetails.exception && evalRes.exceptionDetails.exception.description) || evalRes.exceptionDetails.text || 'Script error');
                            }
                            injectionDone = true;
                            injectedLaunchId = mdl.launchId || 0;
                            injectionPending = false;
                        });
                    })
                    .catch(err => {
                        injectionPending = false;
                        if (injectionDone || injectionFailed) return;
                        const errText = err && err.message ? err.message : String(err);
                        console.error('Failed to inject module script:', errText);
                        injectionAttempts += 1;
                        if (injectionAttempts < 3) {
                            // The page may still be loading. Try again shortly.
                            setTimeout(() => {
                                if (!injectionDone && !injectionFailed) {
                                    injectModuleScript(contextId);
                                }
                            }, 1500);
                            return;
                        }
                        injectionFailed = true;
                        showLoadFailedOverlay(contextId, `Failed to load ${mdl.fullName}: ${errText}. Check the TV network and relaunch TizenBrew.`);
                    });
            };

            client.on('Runtime.executionContextCreated', (msg) => {
                const ctx = msg && msg.context;
                if (!isInjectionContext(ctx)) return;
                injectModuleScript(ctx.id);
            });

            // Fallback: if the page context was created before CDP attached, or the
            // context event was missed, inject into the current page. Do not check
            // the hostname: YouTube can redirect to another host (for example a
            // consent page), and the script must still run.
            fallbackTimer = setInterval(() => {
                if (!mdl || mdl.name === '' || mdl.packageType !== 'mods' || !mdl.mainFile) return;
                if (mdl.evaluateScriptOnDocumentStart) return;
                if (!isAnotherApp && debugSession && sessionId && sessionId !== debugSession.id) return;
                resetInjectionForNewLaunch();
                if (injectionDone || injectionFailed) return;
                if (injectionPending) return;
                client.Runtime.evaluate({
                    expression: '(function(){try{return String(location.href);}catch(e){return "";}})()',
                    returnByValue: true
                }).then(res => {
                    const value = res && res.result && res.result.value;
                    if (!value) return;
                    const href = String(value);
                    if (href.indexOf('http') !== 0) return;
                    injectModuleScript();
                }).catch(() => {});
            }, 1500);

            client.on('disconnect', () => {
                if (fallbackTimer) {
                    clearInterval(fallbackTimer);
                    fallbackTimer = null;
                }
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
