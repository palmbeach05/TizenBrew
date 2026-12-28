"use strict";

const vm = require('vm');
const fetch = require('node-fetch');
const logBus = require('./logBus.js');
const { buildModuleFileUrl, getFetchOptions } = require('./moduleSource.js');

function getServiceFileUrl(mdl) {
    const fullName = mdl.versionedFullName || mdl.fullName;
    const sourceMode = mdl.sourceMode || 'cdn';
    const serviceFile = mdl.serviceFile || '';
    const url = buildModuleFileUrl(fullName, sourceMode, serviceFile);
    logBus.log('DEBUG', 'service-launcher', 'fetching service from: ' + url);
    return url;
}

function startService(mdl, services) {
    if (!mdl || !mdl.fullName || !mdl.serviceFile) {
        return;
    }

    // Prevent launching duplicate concurrent fetches for the same service
    const existing = services.get(mdl.fullName);
    if (existing && (existing.isLoading || !existing.hasCrashed)) {
        return;
    }

    services.set(mdl.fullName, {
        context: null,
        isLoading: true,
        hasCrashed: false,
        error: null
    });

    const sandbox = {};
    const disAllowed = ['services', 'module', 'global', 'inDebug', 'currentClient', 'currentModule'];

    Object.getOwnPropertyNames(global).forEach(prop => {
        // Node.js v4.4.3 does not have Array.prototype.includes
        if (disAllowed.indexOf(prop) >= 0) return;
        sandbox[prop] = global[prop];
    });

    sandbox['require'] = require;
    sandbox['tizen'] = global.tizen;
    sandbox['module'] = { exports: {} };

    // Route module service console.* through logBus so remote logging captures them
    const _moduleName = mdl.name;
    sandbox['console'] = {
        log:   function() { var msg = Array.prototype.slice.call(arguments).join(' '); logBus.log('INFO',  'module:' + _moduleName, msg); console.log.apply(console, arguments); },
        info:  function() { var msg = Array.prototype.slice.call(arguments).join(' '); logBus.log('INFO',  'module:' + _moduleName, msg); console.info.apply(console, arguments); },
        warn:  function() { var msg = Array.prototype.slice.call(arguments).join(' '); logBus.log('WARN',  'module:' + _moduleName, msg); console.warn.apply(console, arguments); },
        error: function() { var msg = Array.prototype.slice.call(arguments).join(' '); logBus.log('ERROR', 'module:' + _moduleName, msg); console.error.apply(console, arguments); }
    };

    const fetchUrl = getServiceFileUrl(mdl);

    fetch(fetchUrl, getFetchOptions(10000, true))
        .then(res => {
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            return res.text();
        })
        .then(script => {
            const ctx = vm.createContext(sandbox);
            services.set(mdl.fullName, {
                context: ctx,
                isLoading: false,
                hasCrashed: false,
                error: null
            });

            try {
                vm.runInContext(script, ctx);
            } catch (e) {
                console.error(`Service ${mdl.fullName} crashed:`, e && e.message ? e.message : e);
                logBus.log('ERROR', 'service-launcher', 'Service ' + mdl.fullName + ' crashed: ' + (e && e.message ? e.message : e));
                services.set(mdl.fullName, {
                    context: ctx,
                    isLoading: false,
                    hasCrashed: true,
                    error: e && e.message ? e.message : String(e)
                });
            }
        })
        .catch(e => {
            const message = e && e.message ? e.message : String(e);
            console.error(`Failed to fetch service ${mdl.fullName}:`, message);
            logBus.log('ERROR', 'service-launcher', 'Failed to fetch service ' + mdl.fullName + ': ' + message);
            services.set(mdl.fullName, {
                context: null,
                isLoading: false,
                hasCrashed: true,
                error: message
            });
        });
}

module.exports = startService;
module.exports.getServiceFileUrl = getServiceFileUrl;
