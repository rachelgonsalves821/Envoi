import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import {
  createAuthorizeRequestHandler,
  createAuthorizationRequestSealer,
  matchesOpenAiPortalRequest
} from '../src/agent-remote-auth.js';
import { codeGrantParameters } from '../src/agent-remote-auth-token.js';
import { CONTAINER_ENV_KEYS } from '../worker/runtime-config.js';
import { selectEnvironment } from '../worker/router.js';

const origin = 'https://www.envoi-agents.com';
const resource = origin + '/mcp';
const callbackId = 'portal-review-test';
const clientId = `https://chatgpt.com/oauth/${callbackId}/client.json`;
const redirectUri = `https://chatgpt.com/connector/oauth/${callbackId}`;
const otherClientId = 'https://chatgpt.com/oauth/client.json';
const otherRedirectUri = 'https://chatgpt.com/connector_platform_oauth_redirect';

function setup(enabled) {
  const clients = new Map([[clientId, redirectUri], [otherClientId, otherRedirectUri]]);
  const sealer = createAuthorizationRequestSealer({ keyMaterial: crypto.randomBytes(32) });
  const authorize = createAuthorizeRequestHandler({
    origin, flags: { remoteMcpOAuth: true }, sealer,
    openAiPortalCallbackId: enabled ? callbackId : undefined,
    resolveClient: async id => clients.has(id) ? {
      clientId: id, redirectUris: [clients.get(id)], connectionRoute: 'remote_mcp_oauth',
      registration: 'metadata_document'
    } : null
  });
  return {
    sealer,
    redirect: async parameters => new URL((await authorize(parameters)).location)
  };
}

function parameters(overrides = {}) {
  return new URLSearchParams({
    client_id: clientId, redirect_uri: redirectUri, response_type: 'code',
    scope: 'envoi.agent envoi.send', state: 'review-state',
    code_challenge: 'A'.repeat(43), code_challenge_method: 'S256', ...overrides
  });
}

test('the configured review client binds the canonical audience and retains an opaque 1536-character state', async () => {
  const { redirect, sealer } = setup(true);
  const state = crypto.randomBytes(1152).toString('base64url');
  const result = await redirect(parameters({ state }));
  assert.equal(result.pathname, '/authorize-agent');
  const sealed = sealer.open(result.searchParams.get('request'));
  assert.equal(sealed.resource, resource);
  assert.equal(sealed.state, state);
  assert.equal(sealed.codeChallenge, 'A'.repeat(43));
  assert.equal(sealed.redirectUri, redirectUri);
  assert.deepEqual(sealed.scopes, ['envoi.agent', 'envoi.send']);
});

test('missing-resource compatibility is off by default and applies only to the configured client', async () => {
  const off = setup(false);
  const on = setup(true);
  assert.equal((await off.redirect(parameters())).searchParams.get('error'), 'invalid_target');
  assert.equal((await on.redirect(parameters({ client_id: otherClientId, redirect_uri: otherRedirectUri }))).searchParams.get('error'), 'invalid_target');
  assert.equal((await off.redirect(parameters({ resource }))).pathname, '/authorize-agent');
  assert.equal((await on.redirect(parameters({ client_id: otherClientId, redirect_uri: otherRedirectUri, resource, state: 'a'.repeat(513) }))).searchParams.get('error'), 'invalid_request');
});

test('the review client still rejects an explicit wrong audience, invalid PKCE, wrong scopes and redirect', async () => {
  const { redirect } = setup(true);
  for (const badResource of ['', 'https://other.example/mcp']) {
    assert.equal((await redirect(parameters({ resource: badResource }))).searchParams.get('error'), 'invalid_target');
  }
  assert.equal((await redirect(parameters({ code_challenge_method: 'plain' }))).searchParams.get('error'), 'invalid_request');
  assert.equal((await redirect(parameters({ scope: 'envoi.send' }))).searchParams.get('error'), 'invalid_scope');
  assert.equal((await redirect(parameters({ redirect_uri: otherRedirectUri }))).searchParams.get('error'), 'invalid_redirect_uri');
  assert.equal((await redirect(parameters({ state: 'a'.repeat(1537) }))).searchParams.get('error'), 'invalid_request');
  const duplicate = parameters({ resource });
  duplicate.append('resource', resource);
  assert.equal((await redirect(duplicate)).searchParams.get('error'), 'invalid_request');
});

test('the Worker forwards the opt-in setting to the application container', () => {
  assert.deepEqual(selectEnvironment({ ENVOI_OPENAI_PORTAL_CALLBACK_ID: callbackId }, CONTAINER_ENV_KEYS, {}),
    { ENVOI_OPENAI_PORTAL_CALLBACK_ID: callbackId });
  assert.deepEqual(selectEnvironment({}, CONTAINER_ENV_KEYS, {}), {});
});

test('the configured token exchange can use the server audience without accepting an explicit replacement', () => {
  const form = new Map([
    ['client_id', clientId], ['code', 'envoi_oauth_code_example'],
    ['redirect_uri', redirectUri], ['code_verifier', 'A'.repeat(43)]
  ]);
  const parse = (configuredId = callbackId) => codeGrantParameters(form, {
    defaultResource: matchesOpenAiPortalRequest(form.get('client_id'), form.get('redirect_uri'), configuredId) ? resource : undefined
  });

  assert.equal(parse().resource, resource);
  assert.equal(parse('another-callback'), null);
  form.set('code_verifier', 'bad');
  assert.equal(parse(), null);
  form.set('code_verifier', 'A'.repeat(43));
  form.set('resource', '');
  assert.equal(parse(), null);
  form.set('resource', 'https://other.example/mcp');
  assert.equal(parse().resource, 'https://other.example/mcp');
  form.delete('resource');
  form.set('redirect_uri', otherRedirectUri);
  assert.equal(parse(), null);
  form.set('redirect_uri', redirectUri);
  form.set('client_id', otherClientId);
  assert.equal(parse(), null);
});
