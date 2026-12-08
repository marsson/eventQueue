/**
 * Book Management System (BMS) — demo "system of reference" for Event Queue.
 *
 * Stateless by design: no database. The only state is in-memory (activity feed
 * and chaos settings) and is lost when the dyno restarts — acceptable for demos.
 *
 *   Outbound (Salesforce -> BMS):  POST /api/books
 *       Called by BookOutboundCommand through the BookOutboundHeroku named credential.
 *       Assigns an externalId and echoes the book back (HTTP 200 — the framework's
 *       BaseRestProxy treats anything other than 200 as an error).
 *
 *   Inbound (BMS -> Salesforce):   POST /demo/inbound
 *       Triggered from the UI. Calls /services/apexrest/api/books in Salesforce
 *       using the OAuth 2.0 Client Credentials flow, which lands a
 *       BOOK_INBOUND_SERVICE event in Queue__c.
 *
 * No npm dependencies: Node >= 20 built-ins only (http, crypto, fetch).
 */
'use strict';

const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const env = process.env;
const PORT = Number(env.PORT || 5000);

const config = {
    sfLoginUrl: (env.SF_LOGIN_URL || '').replace(/\/+$/, ''),
    sfClientId: env.SF_CLIENT_ID || '',
    sfClientSecret: env.SF_CLIENT_SECRET || '',
    sfApiPath: env.SF_BOOKS_PATH || '/services/apexrest/api/books',
    basicUser: env.BMS_BASIC_USER || '',
    basicPass: env.BMS_BASIC_PASS || '',
    uiPassword: env.BMS_UI_PASSWORD || ''
};

// ---------------------------------------------------------------- state

const chaos = {
    outage: false, // every outbound call gets 503
    failureRate: 0, // 0..100 % of outbound calls get 500
    latencyMs: 0, // artificial delay before answering outbound calls
    rejectKeyword: 'REJECT' // titles containing this get a 422 business rejection
};

const FEED_LIMIT = 200;
const feed = [];
let lastSentExternalId = null;

function record(entry) {
    feed.unshift({ id: crypto.randomUUID(), at: new Date().toISOString(), ...entry });
    if (feed.length > FEED_LIMIT) feed.length = FEED_LIMIT;
}

// ---------------------------------------------------------------- helpers

function newExternalId() {
    // Book__c.ExternalId__c is Text(20), unique.
    return 'BMS-' + crypto.randomBytes(5).toString('hex').toUpperCase();
}

function send(res, status, body, headers = {}) {
    const isString = typeof body === 'string';
    res.writeHead(status, {
        'Content-Type': isString ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        ...headers
    });
    res.end(isString ? body : JSON.stringify(body));
}

function readBody(req, limit = 1024 * 1024) {
    return new Promise((resolve, reject) => {
        let size = 0;
        const chunks = [];
        req.on('data', (c) => {
            size += c.length;
            if (size > limit) {
                reject(Object.assign(new Error('Payload too large'), { status: 413 }));
                req.destroy();
                return;
            }
            chunks.push(c);
        });
        req.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8');
            if (!raw) return resolve({});
            try {
                resolve(JSON.parse(raw));
            } catch {
                reject(Object.assign(new Error('Body is not valid JSON'), { status: 400 }));
            }
        });
        req.on('error', reject);
    });
}

function safeEqual(a, b) {
    const ab = Buffer.from(String(a));
    const bb = Buffer.from(String(b));
    return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

function checkBasic(req, user, pass) {
    if (!user && !pass) return true;
    const header = req.headers.authorization || '';
    if (!header.startsWith('Basic ')) return false;
    const [u, ...rest] = Buffer.from(header.slice(6), 'base64').toString('utf8').split(':');
    return safeEqual(u, user) && safeEqual(rest.join(':'), pass);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- Salesforce client

let tokenCache = null; // { accessToken, instanceUrl }

function sfConfigured() {
    return Boolean(config.sfLoginUrl && config.sfClientId && config.sfClientSecret);
}

async function getToken(force = false) {
    if (tokenCache && !force) return tokenCache;
    const res = await fetch(config.sfLoginUrl + '/services/oauth2/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
            grant_type: 'client_credentials',
            client_id: config.sfClientId,
            client_secret: config.sfClientSecret
        })
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
        throw new Error(`OAuth token request failed (${res.status}): ${body.error_description || body.error || 'unknown error'}`);
    }
    tokenCache = { accessToken: body.access_token, instanceUrl: body.instance_url };
    return tokenCache;
}

async function postBookToSalesforce(book) {
    for (let attempt = 0; attempt < 2; attempt++) {
        const { accessToken, instanceUrl } = await getToken(attempt > 0);
        const res = await fetch(instanceUrl + config.sfApiPath, {
            method: 'POST',
            headers: { Authorization: 'Bearer ' + accessToken, 'Content-Type': 'application/json' },
            // BookRestController.newBook(Book book) -> Apex REST binds the "book" key.
            body: JSON.stringify({ book })
        });
        if (res.status === 401 && attempt === 0) continue; // token expired: refresh once
        const text = await res.text();
        return { status: res.status, ok: res.ok, body: text };
    }
    throw new Error('Unauthorized after token refresh');
}

// ---------------------------------------------------------------- sample data

const TITLES = [
    'The Silent Queue', 'Retries at Midnight', 'A Payload Too Far', 'The Dispatcher',
    'Callouts and Consequences', 'Idempotent Hearts', 'The Last Heartbeat', 'Asynchronous Tides',
    'Governor Limits', 'Mixed DML Blues', 'The Platform Event', 'Dead Letter Office',
    'Exponential Backoff', 'Named Credentials', 'The Trigger Happy', 'Batch of Destiny'
];
const AUTHORS = [
    'Ada Lovelace', 'Grace Hopper', 'Alan Turing', 'Katherine Johnson', 'Edsger Dijkstra',
    'Margaret Hamilton', 'Barbara Liskov', 'Donald Knuth', 'Radia Perlman', 'Frances Allen'
];

function pick(list) {
    return list[crypto.randomInt(list.length)];
}

function randomBook() {
    const d = new Date(Date.UTC(1950 + crypto.randomInt(75), crypto.randomInt(12), 1 + crypto.randomInt(28)));
    return {
        name: pick(TITLES),
        author: pick(AUTHORS),
        releaseDate: d.toISOString().slice(0, 10),
        externalId: newExternalId()
    };
}

// ---------------------------------------------------------------- handlers

async function handleOutbound(req, res) {
    if (!checkBasic(req, config.basicUser, config.basicPass)) {
        record({ direction: 'outbound', result: 'rejected', status: 401, message: 'Missing/invalid basic auth' });
        return send(res, 401, { error: 'unauthorized' }, { 'WWW-Authenticate': 'Basic realm="bms"' });
    }

    let book;
    try {
        book = await readBody(req);
    } catch (e) {
        record({ direction: 'outbound', result: 'error', status: e.status || 400, message: e.message });
        return send(res, e.status || 400, { error: e.message });
    }

    if (chaos.latencyMs > 0) await sleep(chaos.latencyMs);

    const base = { direction: 'outbound', sfId: book.id || null, book };

    if (chaos.outage) {
        record({ ...base, result: 'error', status: 503, message: 'Simulated outage' });
        return send(res, 503, { error: 'Book Management System is unavailable (simulated outage)' });
    }
    if (chaos.failureRate > 0 && crypto.randomInt(100) < chaos.failureRate) {
        record({ ...base, result: 'error', status: 500, message: `Random failure (${chaos.failureRate}% rate)` });
        return send(res, 500, { error: 'Unexpected error in Book Management System (simulated)' });
    }

    const problems = [];
    if (!book.name || !String(book.name).trim()) problems.push('name is required');
    if (!book.author || !String(book.author).trim()) problems.push('author is required');
    if (chaos.rejectKeyword && String(book.name || '').toUpperCase().includes(chaos.rejectKeyword.toUpperCase())) {
        problems.push(`title contains blocked keyword "${chaos.rejectKeyword}"`);
    }
    if (problems.length) {
        record({ ...base, result: 'rejected', status: 422, message: problems.join('; ') });
        return send(res, 422, { error: 'Validation failed', details: problems });
    }

    const accepted = { ...book, externalId: book.externalId || newExternalId() };
    record({ ...base, book: accepted, result: 'accepted', status: 200, message: `Catalogued as ${accepted.externalId}` });
    // 200 (not 201): BaseRestProxy.handleResponseStatus only accepts 200.
    return send(res, 200, accepted);
}

async function handleInbound(req, res) {
    if (!sfConfigured()) {
        return send(res, 412, { error: 'Salesforce connection is not configured (SF_LOGIN_URL, SF_CLIENT_ID, SF_CLIENT_SECRET).' });
    }
    const body = await readBody(req);
    const mode = body.mode || 'single';
    const count = mode === 'batch' ? Math.min(Math.max(Number(body.count) || 5, 1), 50) : 1;

    const books = [];
    for (let i = 0; i < count; i++) {
        if (mode === 'duplicate') {
            if (!lastSentExternalId) {
                return send(res, 409, { error: 'Send at least one book first — the duplicate reuses the last externalId.' });
            }
            books.push({ ...randomBook(), externalId: lastSentExternalId });
        } else if (mode === 'single' && body.book) {
            const b = body.book;
            books.push({
                name: String(b.name || '').slice(0, 255),
                author: String(b.author || '').slice(0, 255),
                releaseDate: b.releaseDate || null,
                externalId: newExternalId()
            });
        } else {
            books.push(randomBook());
        }
    }

    const results = [];
    for (const book of books) {
        try {
            const r = await postBookToSalesforce(book);
            if (r.ok && mode !== 'duplicate') lastSentExternalId = book.externalId;
            record({
                direction: 'inbound',
                book,
                result: r.ok ? 'sent' : 'error',
                status: r.status,
                message: r.ok
                    ? mode === 'duplicate'
                        ? 'Accepted by Salesforce — expect the Queue__c event to fail on the unique ExternalId__c'
                        : 'Accepted by Salesforce — BOOK_INBOUND_SERVICE queued'
                    : `Salesforce rejected the request: ${r.body.slice(0, 300)}`
            });
            results.push({ externalId: book.externalId, status: r.status, ok: r.ok });
        } catch (e) {
            record({ direction: 'inbound', book, result: 'error', status: 0, message: e.message });
            results.push({ externalId: book.externalId, ok: false, error: e.message });
        }
    }
    return send(res, 200, { results });
}

function handleSettings(body) {
    if (typeof body.outage === 'boolean') chaos.outage = body.outage;
    if (body.failureRate !== undefined) chaos.failureRate = Math.min(Math.max(Number(body.failureRate) || 0, 0), 100);
    if (body.latencyMs !== undefined) chaos.latencyMs = Math.min(Math.max(Number(body.latencyMs) || 0, 0), 60000);
    if (typeof body.rejectKeyword === 'string') chaos.rejectKeyword = body.rejectKeyword.trim().slice(0, 40);
    return chaos;
}

function state() {
    return {
        chaos,
        salesforce: { configured: sfConfigured(), loginUrl: config.sfLoginUrl || null, connected: Boolean(tokenCache) },
        outboundAuth: Boolean(config.basicUser || config.basicPass),
        lastSentExternalId,
        feed
    };
}

// ---------------------------------------------------------------- router

const indexHtml = path.join(__dirname, 'public', 'index.html');

const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const route = `${req.method} ${url.pathname.replace(/\/+$/, '') || '/'}`;

    try {
        if (route === 'POST /api/books') return await handleOutbound(req, res);
        if (route === 'GET /health') return send(res, 200, { ok: true });

        // Everything below is the demo UI / control plane.
        if (config.uiPassword && !checkBasic(req, 'demo', config.uiPassword)) {
            return send(res, 401, 'Authentication required', { 'WWW-Authenticate': 'Basic realm="bms-demo"' });
        }
        if (route === 'GET /') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
            return fs.createReadStream(indexHtml).pipe(res);
        }
        if (route === 'GET /demo/state') return send(res, 200, state());
        if (route === 'POST /demo/settings') return send(res, 200, handleSettings(await readBody(req)));
        if (route === 'POST /demo/inbound') return await handleInbound(req, res);
        if (route === 'POST /demo/reset') {
            feed.length = 0;
            lastSentExternalId = null;
            return send(res, 200, state());
        }
        if (route === 'POST /demo/test-connection') {
            if (!sfConfigured()) return send(res, 412, { ok: false, error: 'Salesforce connection is not configured.' });
            try {
                const t = await getToken(true);
                return send(res, 200, { ok: true, instanceUrl: t.instanceUrl });
            } catch (e) {
                return send(res, 502, { ok: false, error: e.message });
            }
        }
        return send(res, 404, { error: 'not found' });
    } catch (e) {
        console.error(e);
        return send(res, e.status || 500, { error: e.message });
    }
});

server.listen(PORT, () => {
    console.log(`BMS listening on :${PORT} (Salesforce ${sfConfigured() ? 'configured' : 'NOT configured'})`);
});
