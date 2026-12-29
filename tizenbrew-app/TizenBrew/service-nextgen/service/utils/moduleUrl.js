"use strict";

const http = require('http');
const https = require('https');
const fetch = require('node-fetch');

const httpAgent = new http.Agent({ keepAlive: true });
const httpsAgent = new https.Agent({
    keepAlive: true,
    rejectUnauthorized: false
});

function getAgent(parsedUrl) {
    if (parsedUrl && parsedUrl.protocol === 'http:') {
        return httpAgent;
    }
    return httpsAgent;
}

function normalizeOwnerRepo(value) {
    let v = String(value || '').trim();
    // Strip prefixes in a loop so "gh/https://github.com/..." also works
    let prev = '';
    while (prev !== v) {
        prev = v;
        v = v.replace(/^gh\//i, '');
        v = v.replace(/^https?:\/\//i, '');
        v = v.replace(/^(www\.)?github\.com\//i, '');
    }
    v = v.replace(/[?#].*$/, '');
    v = v.replace(/\.git$/i, '');
    v = v.replace(/^\/+|\/+$/g, '');
    const treeMatch = v.match(/^([^/]+\/[^/]+)\/tree\/(.+)$/i);
    if (treeMatch) {
        v = `${treeMatch[1]}@${treeMatch[2]}`;
    }
    return v;
}

function normalizeNpmName(value) {
    let v = String(value || '').trim();
    let prev = '';
    while (prev !== v) {
        prev = v;
        v = v.replace(/^npm\//i, '');
        v = v.replace(/^https?:\/\/(www\.)?npmjs\.com\/package\//i, '');
        v = v.replace(/^https?:\/\/(www\.)?npmjs\.com\//i, '');
    }
    v = v.replace(/[?#].*$/, '');
    v = v.replace(/^\/+|\/+$/g, '');
    return v;
}

// Accept "gh/owner/repo", full GitHub URLs, ".git" links and npm links,
// and turn them into the short form TizenBrew stores in the config.
function normalizeModuleName(moduleFullName) {
    if (typeof moduleFullName !== 'string') return '';
    const raw = moduleFullName.trim();
    if (!raw) return '';

    const lower = raw.toLowerCase();
    if (lower.indexOf('gh/') === 0 || lower.indexOf('gh:') === 0) {
        const repo = normalizeOwnerRepo(raw);
        return repo ? `gh/${repo}` : '';
    }
    if (lower.indexOf('npm/') === 0 || lower.indexOf('npm:') === 0) {
        const pkg = normalizeNpmName(raw);
        return pkg ? `npm/${pkg}` : '';
    }
    if (/npmjs\.com/i.test(raw)) {
        const pkg = normalizeNpmName(raw);
        return pkg ? `npm/${pkg}` : '';
    }
    if (/github\.com/i.test(raw)) {
        const repo = normalizeOwnerRepo(raw);
        if (repo.indexOf('/') !== -1) {
            return `gh/${repo}`;
        }
        return repo ? `npm/${normalizeNpmName(repo)}` : '';
    }
    if (/^https?:\/\//i.test(raw)) {
        const pkg = normalizeNpmName(raw);
        return pkg ? `npm/${pkg}` : '';
    }
    if (raw.charAt(0) === '@' || raw.indexOf('/') === -1) {
        return `npm/${normalizeNpmName(raw)}`;
    }
    return `gh/${normalizeOwnerRepo(raw)}`;
}

function isGitHubModule(moduleFullName) {
    return typeof moduleFullName === 'string' && moduleFullName.indexOf('gh/') === 0;
}

function normalizeFilePath(filePath) {
    if (!filePath) return '';
    let normalized = String(filePath);
    while (normalized.indexOf('./') === 0) {
        normalized = normalized.slice(2);
    }
    while (normalized.indexOf('/') === 0) {
        normalized = normalized.slice(1);
    }
    return normalized;
}

function appendCacheBuster(url) {
    const sep = url.indexOf('?') === -1 ? '?' : '&';
    return `${url}${sep}_tb=${Date.now()}`;
}

// Return every URL to try for one module file, in order of preference.
function getModuleUrls(moduleFullName, filePath) {
    const normalized = normalizeModuleName(moduleFullName) || moduleFullName;
    const cleanPath = normalizeFilePath(filePath);

    if (isGitHubModule(normalized)) {
        const rest = normalized.slice(3);
        const parts = rest.split('/');
        const owner = parts[0];
        const repoAndRef = parts[1] || '';
        const extraPath = parts.slice(2).join('/');

        let repo = repoAndRef;
        let ref = 'HEAD';
        const atIndex = repoAndRef.indexOf('@');
        if (atIndex !== -1) {
            repo = repoAndRef.slice(0, atIndex);
            ref = repoAndRef.slice(atIndex + 1) || 'HEAD';
        }

        const fullPath = extraPath ? `${extraPath}/${cleanPath}` : cleanPath;
        const repoPath = `${owner}/${repo}`;
        const urls = [];
        const seen = {};
        const add = (refName) => {
            const key = `${repoPath}@${refName}`;
            if (seen[key]) return;
            seen[key] = true;
            urls.push(`https://raw.githubusercontent.com/${repoPath}/${refName}/${fullPath}`);
            if (refName !== 'HEAD') {
                urls.push(`https://cdn.jsdelivr.net/gh/${repoPath}@${refName}/${fullPath}`);
            }
        };

        add(ref);
        if (ref === 'HEAD') {
            add('main');
            add('master');
        }
        return urls;
    }

    return [`https://cdn.jsdelivr.net/${normalized}/${cleanPath}`];
}

function resolveModuleUrl(moduleFullName, filePath, options) {
    const opts = options || {};
    const url = getModuleUrls(moduleFullName, filePath)[0];
    return opts.cacheBust === false ? url : appendCacheBuster(url);
}

function getFetchOptions(moduleFullName, timeoutMs) {
    const timeout = typeof timeoutMs === 'number' ? timeoutMs : 8000;
    if (isGitHubModule(normalizeModuleName(moduleFullName) || moduleFullName)) {
        return {
            agent: getAgent,
            timeout: timeout,
            headers: {
                'Cache-Control': 'no-cache, no-store, must-revalidate',
                'Pragma': 'no-cache'
            }
        };
    }
    return {
        agent: getAgent,
        timeout: timeout
    };
}

// Fetch one module file. If the first host fails (for example
// raw.githubusercontent.com is blocked on the TV network), try the next URL.
function fetchModuleFile(moduleFullName, filePath, timeoutMs) {
    const urls = getModuleUrls(moduleFullName, filePath);

    const attempt = (index) => {
        if (index >= urls.length) {
            return Promise.reject(new Error('All module URLs failed'));
        }
        // Cache-bust every URL. GitHub raw and jsDelivr can serve an old copy
        // of a module script for hours, so a changed TizenTube would not apply.
        const fetchUrl = appendCacheBuster(urls[index]);
        return fetch(fetchUrl, getFetchOptions(moduleFullName, timeoutMs))
            .then(res => {
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                return res;
            })
            .catch(err => {
                if (index + 1 < urls.length) {
                    return attempt(index + 1);
                }
                throw err;
            });
    };

    return attempt(0);
}

module.exports = {
    isGitHubModule,
    normalizeModuleName,
    getModuleUrls,
    resolveModuleUrl,
    getFetchOptions,
    fetchModuleFile,
    getAgent
};
