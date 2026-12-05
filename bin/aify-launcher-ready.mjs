// Report a bound launcher's setup checkpoint to its own host, before the runtime starts.
import fs from 'node:fs';
import http from 'node:http';
import { idProblems } from '../lib/agent-definition-schema.mjs';

const INSTANCE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const LIFETIME = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const TOKEN = /^[0-9a-f]{64}$/;

function checkpoint(env, tokenInput) {
  const { AIFY_AGENT_ID: agentId, AIFY_ENV_INSTANCE: instance, AIFY_LIFETIME: lifetime } = env;
  const endpoint = env.AIFY_ENV_ENDPOINT;
  const token = tokenInput.replace(/\n$/, '');
  if (idProblems(agentId).length || !INSTANCE.test(instance ?? '') || !LIFETIME.test(lifetime ?? '') || !TOKEN.test(token)) return null;
  if (!/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(endpoint ?? '') || Number(endpoint.split(':').at(-1)) > 65535) return null;
  return { url: new URL(`/agents/${encodeURIComponent(agentId)}/launcher-ready`, endpoint), agentId, instance, lifetime, token };
}

function accepted(body, { agentId, instance, lifetime }) {
  return body !== null && typeof body === 'object' && Object.keys(body).length === 4
    && body.acknowledged === true && body.agentId === agentId && body.instance === instance && body.lifetime === lifetime;
}

async function post(launch) {
  const { url, instance, lifetime, token } = launch;
  const reply = await new Promise((resolve, reject) => {
    // Direct loopback, no proxy or redirect; neither stderr nor argv carries the body.
    const request = http.request(url, { method: 'POST', agent: false, headers: { 'content-type': 'application/json' } }, resolve);
    request.on('error', reject);
    request.end(JSON.stringify({ instance, lifetime, token }));
  });
  if (reply.statusCode !== 200) { reply.destroy(); return false; }
  let body = '';
  reply.setEncoding('utf8');
  for await (const chunk of reply) {
    body += chunk;
    if (body.length > 4096) return false;
  }
  return accepted(JSON.parse(body), launch);
}

try {
  const launch = checkpoint(process.env, fs.readFileSync(0, 'utf8'));
  if (!launch || !await post(launch)) process.exitCode = 78;
} catch {
  process.exitCode = 78;
}
