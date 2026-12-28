"use strict";

const { readConfig, parseModuleEntry, readModulesDiskCache, writeModulesDiskCache } = require('./configuration.js');
const { getPackageJsonUrls, getFetchOptions } = require('./moduleSource.js');
const logBus = require('./logBus.js');
const fetch = require('node-fetch');

function fetchFirstUrl(urls, state, timeoutMs) {
    state = state || { rateLimited: false };
    if (urls.length === 0) {
        const err = new Error('No URLs to try');
        err.rateLimited = state.rateLimited;
        return Promise.reject(err);
    }
    const currentUrl = urls[0];
    return fetch(currentUrl, getFetchOptions(timeoutMs || 7000, true))
        .then(res => {
            const isGitHub = currentUrl.indexOf('githubusercontent.com') !== -1;
            const isRateLimit = res.status === 429 || (res.status === 403 && isGitHub);
            if (isRateLimit) {
                logBus.log('WARN', 'moduleLoader', 'GitHub rate limit - trying fallback', { url: currentUrl });
                state.rateLimited = true;
                if (urls.length > 1) return fetchFirstUrl(urls.slice(1), state, timeoutMs);
                const err = new Error('GitHub rate limit exceeded');
                err.rateLimited = true;
                throw err;
            }
            if (!res.ok) {
                if (urls.length > 1) return fetchFirstUrl(urls.slice(1), state, timeoutMs);
                throw new Error('HTTP ' + res.status);
            }
            return res.json().then(data => ({ data, rateLimited: state.rateLimited, resolvedUrl: currentUrl }));
        })
        .catch(err => {
            if (err.rateLimited !== undefined) throw err;
            if (urls.length > 1) return fetchFirstUrl(urls.slice(1), state, timeoutMs);
            throw err;
        });
}

function fetchPackageJsonWithRetry(module, sourceMode, retriesLeft) {
    const urls = getPackageJsonUrls(module, sourceMode);
    return fetchFirstUrl(urls, { rateLimited: false }, 7000)
        .catch(err => {
            if (retriesLeft > 0) {
                return new Promise(resolve => setTimeout(resolve, 600))
                    .then(() => fetchPackageJsonWithRetry(module, sourceMode, retriesLeft - 1));
            }
            throw err;
        });
}

function buildUnknownModule(module, sourceMode, rateLimited, error) {
    const splitData = [
        module.substring(0, module.indexOf('/') === -1 ? module.length : module.indexOf('/')),
        module.indexOf('/') === -1 ? module : module.substring(module.indexOf('/') + 1)
    ];
    const rateLimitedError = Boolean(rateLimited || (error && error.rateLimited));
    return {
        appName: 'Unknown Module',
        name: splitData[1],
        fullName: module,
        versionedFullName: module,
        appPath: '',
        keys: [],
        moduleType: splitData[0],
        packageType: 'app',
        serviceFile: undefined,
        sourceMode: sourceMode,
        rateLimited: rateLimitedError,
        isBroken: true,
        description: rateLimitedError
            ? 'GitHub rate limit hit for ' + module + '. Try again later or switch to CDN mode.'
            : 'Unknown module ' + module + '. Please check the module name and try again.'
    };
}

function buildModuleData(module, moduleJson, sourceMode, rateLimited, resolvedUrl) {
    const splitIdx = module.indexOf('/');
    const moduleMetadata = splitIdx === -1
        ? { type: '', name: module }
        : { type: module.substring(0, splitIdx), name: module.substring(splitIdx + 1) };

    let versionedModule = module;
    if (moduleMetadata.type === 'gh') {
        versionedModule = module.indexOf('@') !== -1 ? module : module + '@main';
    } else if (moduleJson.version) {
        versionedModule = module + '@' + moduleJson.version;
    }

    const usedMode = rateLimited ? 'cdn-fallback' : sourceMode;
    logBus.log('INFO', 'moduleLoader', 'Package.json resolved for ' + module, {
        configuredMode: sourceMode,
        usedMode: usedMode,
        rateLimited: rateLimited || false,
        packageJsonUrl: resolvedUrl
    });

    const proxyBase = 'http://127.0.0.1:8081/module/' + encodeURIComponent(versionedModule);
    const appProxyUrl = proxyBase + '/' + moduleJson.appPath + '?sourceMode=' + sourceMode;

    const base = {
        fullName: module,
        versionedFullName: versionedModule,
        appName: moduleJson.appName,
        version: moduleJson.version,
        name: moduleMetadata.name,
        keys: moduleJson.keys || [],
        moduleType: moduleMetadata.type,
        description: moduleJson.description,
        serviceFile: moduleJson.serviceFile,
        sourceMode: sourceMode,
        rateLimited: rateLimited || false
    };

    if (moduleJson.packageType === 'app') {
        return Object.assign({}, base, { appPath: appProxyUrl, packageType: 'app' });
    }

    if (moduleJson.packageType === 'mods') {
        return Object.assign({}, base, {
            appPath: moduleJson.websiteURL || '',
            packageType: 'mods',
            tizenAppId: moduleJson.tizenAppId,
            mainFile: moduleJson.main,
            evaluateScriptOnDocumentStart: Boolean(moduleJson.evaluateScriptOnDocumentStart)
        });
    }

    return buildUnknownModule(module, sourceMode, rateLimited, null);
}

function getModuleConfigEntries() {
    const config = readConfig();
    const modules = config.modules || [];
    const globalSourceMode = config.globalSourceMode || 'cdn';
    return modules.map(entry => parseModuleEntry(entry, globalSourceMode)).filter(m => m.moduleName);
}

function getCachedModulesForConfig() {
    const entries = getModuleConfigEntries();
    const diskCache = readModulesDiskCache();

    if (entries.length === 0) {
        return [];
    }

    const result = [];
    for (let i = 0; i < entries.length; i++) {
        const fullName = entries[i].moduleName;
        const cached = diskCache[fullName];
        if (cached && cached.fullName === fullName && !cached.isBroken && cached.appPath) {
            result.push(cached);
        } else {
            return null;
        }
    }
    return result;
}

function loadModules() {
    const entries = getModuleConfigEntries();
    const diskCache = readModulesDiskCache();
    let cacheUpdated = false;

    const modulePromises = entries.map(entry => {
        const module = entry.moduleName;
        const sourceMode = entry.sourceMode;
        return fetchPackageJsonWithRetry(module, sourceMode, 1)
            .then(result => {
                const moduleData = buildModuleData(module, result.data, sourceMode, result.rateLimited, result.resolvedUrl);
                if (!moduleData.isBroken && moduleData.appPath) {
                    diskCache[module] = moduleData;
                    cacheUpdated = true;
                }
                return moduleData;
            })
            .catch(e => {
                logBus.log('ERROR', 'moduleLoader', 'Failed to load module ' + module + ': ' + (e && e.message ? e.message : e));

                // Fall back to last-known-good cached metadata so slow TV Wi-Fi doesn't break modules
                const cached = diskCache[module];
                if (cached && cached.fullName === module && !cached.isBroken && cached.appPath) {
                    return cached;
                }
                return buildUnknownModule(module, sourceMode, e && e.rateLimited, e);
            });
    });

    return Promise.all(modulePromises).then(loaded => {
        if (cacheUpdated) {
            writeModulesDiskCache(diskCache);
        }
        return loaded;
    });
}

loadModules.getCachedModulesForConfig = getCachedModulesForConfig;
module.exports = loadModules;
