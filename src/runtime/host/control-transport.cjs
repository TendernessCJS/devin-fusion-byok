'use strict';
const http = require('node:http');

const MAX_RESPONSE_BYTES = 64 * 1024;

// Control-plane transport via the public ClientRequest *constructor*. The
// extension host may patch http.request/http.get under proxySupport:override,
// which would silently route this bearer-token call through the user's proxy;
// constructing the request directly keeps the token on 127.0.0.1. agent:false
// gives every attempt a fresh TCP connection (same-port handover races), and
// redirects are never followed — a 3xx answer is a failed attempt.
function httpFetch(url, init = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (error, value) => {
      if (settled) return;
      settled = true;
      if (error) reject(error); else resolve(value);
    };
    const abortError = () => Object.assign(new TypeError('fetch failed'), { code: 'ECONNRESET' });
    let request;
    try {
      request = new http.ClientRequest(url, {
        method: init.method || 'GET', agent: false, headers: init.headers,
      }, response => {
        const chunks = [];
        let length = 0;
        response.on('data', chunk => {
          length += chunk.length;
          if (length > MAX_RESPONSE_BYTES) { request.destroy(abortError()); return; }
          chunks.push(chunk);
        });
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          done(null, { ok: response.statusCode >= 200 && response.statusCode < 300,
            status: response.statusCode, json: async () => JSON.parse(text), text: async () => text });
        });
        response.on('error', error => done(error));
        response.on('aborted', () => done(abortError()));
        response.resume();
      });
    } catch (error) { return done(error); }
    const onAbort = () => request.destroy(abortError());
    request.on('error', error => done(error));
    if (init.signal?.aborted) { request.destroy(abortError()); return; }
    init.signal?.addEventListener('abort', onAbort, { once: true });
    request.on('close', () => init.signal?.removeEventListener('abort', onAbort));
    request.end(init.body);
  });
}

module.exports = { httpFetch, MAX_RESPONSE_BYTES };
