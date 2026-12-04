import assert from 'node:assert/strict';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import test from 'node:test';

process.env.VERCEL = '1';
process.env.HARBOR_HEALTH_SERVICE_TOKEN = 'synthetic-consent-test-token';
const { handleRequest } = await import('../agent/server.ts');
const { pool } = await import('../lib/db.ts');
const { generateAiJsonResponse } = await import('../lib/ai-provider.ts');
const { createPreferredGeneration } = await import('../agent/capabilities/chatgpt-plan/preferred-generation.ts');
const {
  EXTERNAL_AI_OCR, EXTERNAL_AI_QUESTIONS, EXTERNAL_AI_HEALTH_TOPICS, EXTERNAL_AI_CONSULTATION_REVIEW,
  ExternalAiConsentError, withExternalAiConsent,
} = await import('../lib/external-ai-consent.ts');

const subject = '00000000-0000-4000-8000-000000000101';
const auth = { authorization: 'Bearer synthetic-consent-test-token' };
const trusted = { ...auth, 'x-harbor-subject-id': subject };

async function request(capability: string, headers: Record<string, string>, body: object) {
  let status = 0;
  let payload: Record<string, unknown> = {};
  const req = Object.assign(Readable.from([]), {
    method: 'POST', url: '/api/capabilities/' + capability, headers, body,
  });
  const response = {
    setHeader() {},
    writeHead(result: number) { status = result; },
    end(contents: string) { payload = JSON.parse(contents); },
  };
  await handleRequest(req as unknown as IncomingMessage, response as unknown as ServerResponse);
  return { status, payload };
}

test('external AI routes require internal authentication and the current grant for their own purpose', async (t) => {
  const provider = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected model call'); });
  const reads: unknown[][] = [];
  let databaseAvailable = true;
  t.mock.method(pool, 'connect', async () => ({
    async query(sql: string, params: unknown[]) {
      assert.match(sql, /health\.external_ai_consent_is_active/);
      reads.push(params);
      if (!databaseAvailable) throw new Error('Synthetic database outage');
      return { rows: [{ allowed: false }] };
    },
    release() {},
  }));
  const routes = [
    ['health-ocr', EXTERNAL_AI_OCR],
    ['health-image-ocr', EXTERNAL_AI_OCR],
    ['health-doctor-questions', EXTERNAL_AI_QUESTIONS],
    ['health-medication-explanation', EXTERNAL_AI_HEALTH_TOPICS],
    ['health-condition-explanation', EXTERNAL_AI_HEALTH_TOPICS],
    ['health-consultation-review', EXTERNAL_AI_CONSULTATION_REVIEW],
  ] as const;
  const input = { userId: subject, documentContent: 'Synthetic example' };

  for (const [capability, purpose] of routes) {
    assert.equal((await request(capability, {}, input)).status, 401, capability);
    const missingSubject = await request(capability, auth, input);
    assert.equal(missingSubject.status, 403, capability);
    assert.equal(missingSubject.payload.code, 'HEALTH_AI_CONSENT_REQUIRED', capability);

    const refused = await request(capability, trusted, input);
    assert.equal(refused.status, 403, capability);
    assert.equal(refused.payload.code, 'HEALTH_AI_CONSENT_REQUIRED', capability);
    assert.deepEqual(reads.at(-1), [subject, purpose]);
  }
  assert.equal(reads.length, routes.length);

  databaseAvailable = false;
  const unavailable = await request('health-ocr', trusted, input);
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.payload.code, 'HEALTH_AI_CONSENT_UNAVAILABLE');
  assert.equal(reads.length, routes.length + 1);

  const localOcr = await request('health-ocr', trusted, { documentType: 'functional', documentContent: 'Local test' });
  assert.equal(localOcr.status, 200);
  assert.equal(localOcr.payload.success, true);
  assert.equal(reads.length, routes.length + 1);

  for (const [capability, code] of [
    ['health-marker-explanation', 'HEALTH_MARKER_EXPLANATION_RETIRED'],
    ['health-detailed-explanation', 'DETAILED_EXPLANATION_RETIRED'],
    ['health-detailed-explanation-batch', 'DETAILED_EXPLANATION_RETIRED'],
  ]) {
    const retired = await request(capability, trusted, input);
    assert.equal(retired.status, 410, capability);
    assert.equal(retired.payload.code, code, capability);
  }
  assert.equal(provider.mock.callCount(), 0);
});

test('checks again before provider fallback after a grant is withdrawn', async (t) => {
  delete process.env.HARBOR_AI_PRIMARY;
  process.env.GEMINI_API_KEY = 'synthetic-gemini-token';
  process.env.OPENAI_API_KEY = 'synthetic-openai-token';
  let active = true;
  let reads = 0;
  const provider = t.mock.method(globalThis, 'fetch', async () => {
    active = false;
    return new Response(null, { status: 404 });
  });

  await assert.rejects(
    withExternalAiConsent(subject, EXTERNAL_AI_QUESTIONS, async () => {
      try {
        await generateAiJsonResponse({ systemPrompt: 'Test', userPrompt: 'Synthetic example' });
      } catch {
        // A local fallback must not mask a provider-boundary consent denial.
      }
    }, async () => { reads += 1; return active; }),
    error => error instanceof ExternalAiConsentError && error.code === 'HEALTH_AI_CONSENT_REQUIRED',
  );
  assert.equal(provider.mock.callCount(), 1);
  assert.equal(reads, 3);
});

test('revocation prevents trying a backup credential in preferred provider routing', async () => {
  let active = true;
  let calls = 0;
  const generate = createPreferredGeneration({
    accessToken: async () => 'synthetic-plan-token',
    environment: { HARBOR_CHATGPT_OWNER_ID: subject, OPENAI_API_KEY: 'sk-synthetic-backup' },
    audit() {},
    request: async () => {
      calls += 1;
      active = false;
      throw new Error('Synthetic provider failure');
    },
  });

  await assert.rejects(
    withExternalAiConsent(subject, EXTERNAL_AI_OCR,
      () => generate({ prompt: 'Synthetic example', imageBase64: 'YWJj' }), async () => active),
    error => error instanceof ExternalAiConsentError && error.code === 'HEALTH_AI_CONSENT_REQUIRED',
  );
  assert.equal(calls, 1);
});
