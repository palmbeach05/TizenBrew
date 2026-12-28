"use strict";

const fs = require('fs');

const TB_CONFIG_PATH = '/home/owner/share/tizenbrewConfig.json';
const MODULES_CACHE_PATH = '/home/owner/share/tizenbrewModulesCache.json';

const REMOTE_LOGGING_DEFAULTS = { enabled: false, ip: '', port: 3030 };

function getDefaultConfig() {
    return {
        modules: [],
        autoLaunchServiceList: [],
        autoLaunchModule: '',
        defaultModule: '',
        globalSourceMode: 'cdn',
        remoteLogging: Object.assign({}, REMOTE_LOGGING_DEFAULTS)
    };
}

function normalizeModuleEntry(entry) {
    if (typeof entry === 'string') {
        return entry.length > 0 ? entry : null;
    }
    if (entry && typeof entry === 'object') {
        const name = entry.name || entry.module || '';
        if (typeof name !== 'string' || name.length === 0) return null;
        return {
            name: name,
            sourceMode: entry.sourceMode === 'direct' ? 'direct' : 'cdn'
        };
    }
    return null;
}

function normalizeConfig(raw) {
    const defaults = getDefaultConfig();
    if (!raw || typeof raw !== 'object') {
        return defaults;
    }

    const modules = Array.isArray(raw.modules)
        ? raw.modules.map(normalizeModuleEntry).filter(Boolean)
        : defaults.modules;

    let autoLaunchServiceList = [];
    if (Array.isArray(raw.autoLaunchServiceList)) {
        autoLaunchServiceList = raw.autoLaunchServiceList.filter(m => typeof m === 'string' && m.length > 0);
    } else if (typeof raw.autoLaunchServiceList === 'string' && raw.autoLaunchServiceList.length > 0) {
        autoLaunchServiceList = [raw.autoLaunchServiceList];
    }

    const remoteLogging = raw.remoteLogging && typeof raw.remoteLogging === 'object'
        ? {
            enabled: !!raw.remoteLogging.enabled,
            ip: String(raw.remoteLogging.ip || ''),
            port: Number(raw.remoteLogging.port) || 3030
        }
        : Object.assign({}, REMOTE_LOGGING_DEFAULTS);

    return {
        modules: modules,
        autoLaunchServiceList: autoLaunchServiceList,
        autoLaunchModule: typeof raw.autoLaunchModule === 'string' ? raw.autoLaunchModule : '',
        defaultModule: typeof raw.defaultModule === 'string' ? raw.defaultModule : '',
        globalSourceMode: raw.globalSourceMode === 'direct' ? 'direct' : 'cdn',
        remoteLogging: remoteLogging
    };
}

function readConfig() {
    try {
        if (!fs.existsSync(TB_CONFIG_PATH)) {
            return getDefaultConfig();
        }
        const raw = fs.readFileSync(TB_CONFIG_PATH, 'utf8');
        if (!raw || !raw.trim()) {
            return getDefaultConfig();
        }
        return normalizeConfig(JSON.parse(raw));
    } catch (e) {
        console.error('Failed to read config, using defaults:', e && e.message ? e.message : e);
        return getDefaultConfig();
    }
}

function writeJsonAtomic(filePath, data) {
    const json = JSON.stringify(data, null, 4);
    const tmpPath = `${filePath}.tmp`;
    try {
        // 0666 so other apps (e.g. Tizen App Manager) can also read/write this file
        fs.writeFileSync(tmpPath, json, { encoding: 'utf8', mode: 0o666 });
        fs.renameSync(tmpPath, filePath);
    } catch (e) {
        // Fallback to direct write if rename across mounts/permissions fails
        try {
            fs.writeFileSync(filePath, json, { encoding: 'utf8', mode: 0o666 });
        } catch (err) {
            console.error(`Failed to write ${filePath}:`, err && err.message ? err.message : err);
        }
        try {
            if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
        } catch (cleanupErr) {}
    }
    try { fs.chmodSync(filePath, 0o666); } catch (_) {}
}

function writeConfig(config) {
    writeJsonAtomic(TB_CONFIG_PATH, normalizeConfig(config));
}

function readModulesDiskCache() {
    try {
        if (!fs.existsSync(MODULES_CACHE_PATH)) {
            return {};
        }
        const raw = fs.readFileSync(MODULES_CACHE_PATH, 'utf8');
        if (!raw || !raw.trim()) {
            return {};
        }
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (e) {
        return {};
    }
}

function writeModulesDiskCache(cacheMap) {
    if (!cacheMap || typeof cacheMap !== 'object') return;
    writeJsonAtomic(MODULES_CACHE_PATH, cacheMap);
}

// Normalise a raw module entry (string or object) into { moduleName, sourceMode }
function parseModuleEntry(entry, defaultSourceMode) {
    const fallbackMode = defaultSourceMode === 'direct' ? 'direct' : 'cdn';
    if (typeof entry === 'string') {
        return { moduleName: entry, sourceMode: fallbackMode };
    }
    if (entry && typeof entry === 'object') {
        return {
            moduleName: entry.name || entry.module || '',
            sourceMode: entry.sourceMode === 'direct' ? 'direct' : fallbackMode
        };
    }
    return { moduleName: '', sourceMode: fallbackMode };
}

function getModuleEntryName(entry) {
    if (typeof entry === 'string') return entry;
    if (entry && typeof entry === 'object') return entry.name || entry.module || '';
    return '';
}

module.exports = {
    readConfig,
    writeConfig,
    readModulesDiskCache,
    writeModulesDiskCache,
    parseModuleEntry,
    getModuleEntryName
};
