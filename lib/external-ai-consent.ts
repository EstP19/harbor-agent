import { AsyncLocalStorage } from 'node:async_hooks';
import { query } from './db.ts';

export const EXTERNAL_AI_OCR = 'external_ai_ocr_v1';
export const EXTERNAL_AI_QUESTIONS = 'external_ai_questions_v1';
export const EXTERNAL_AI_HEALTH_TOPICS = 'external_ai_health_topics_v1';
export const EXTERNAL_AI_CONSULTATION_REVIEW = 'external_ai_consultation_review_v1';

type Purpose = typeof EXTERNAL_AI_OCR | typeof EXTERNAL_AI_QUESTIONS
  | typeof EXTERNAL_AI_HEALTH_TOPICS | typeof EXTERNAL_AI_CONSULTATION_REVIEW;
type ConsentReader = (subjectId: string, purpose: Purpose, signal: AbortSignal) => Promise<boolean>;
type ConsentCode = 'HEALTH_AI_CONSENT_REQUIRED' | 'HEALTH_AI_CONSENT_UNAVAILABLE';
const consentScope = new AsyncLocalStorage<(signal?: AbortSignal) => Promise<void>>();

export class ExternalAiConsentError extends Error {
  readonly code: ConsentCode;

  constructor(code: ConsentCode) {
    super(code);
    this.code = code;
  }
}

async function readConsent(subjectId: string, purpose: Purpose, signal: AbortSignal) {
  const { rows } = await query<{ allowed: boolean }>(
    'SELECT health.external_ai_consent_is_active($1::uuid, $2::text) AS allowed',
    [subjectId, purpose],
    signal,
  );
  return rows[0]?.allowed === true;
}

/** The subject must come from an authenticated internal caller, never the request body. */
export async function withExternalAiConsent<T>(
  subjectId: string | string[] | undefined,
  purpose: Purpose,
  run: () => Promise<T>,
  read: ConsentReader = readConsent,
): Promise<T> {
  if (typeof subjectId !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(subjectId)) {
    throw new ExternalAiConsentError('HEALTH_AI_CONSENT_REQUIRED');
  }

  let rejected: ExternalAiConsentError | undefined;
  const authorize = async (signal?: AbortSignal) => {
    if (rejected) throw rejected;
    signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(5_000);
    let allowed: boolean;
    try {
      allowed = await read(subjectId, purpose, signal ? AbortSignal.any([signal, timeout]) : timeout);
    } catch {
      signal?.throwIfAborted();
      rejected = new ExternalAiConsentError('HEALTH_AI_CONSENT_UNAVAILABLE');
      throw rejected;
    }
    signal?.throwIfAborted();
    if (allowed !== true) {
      rejected = new ExternalAiConsentError('HEALTH_AI_CONSENT_REQUIRED');
      throw rejected;
    }
  };

  await authorize();
  try {
    const result = await consentScope.run(authorize, run);
    if (rejected) throw rejected;
    return result;
  } catch (error) {
    // Some handlers translate model failures or fall back locally. Keep a denial explicit.
    throw rejected ?? error;
  }
}

/** Recheck at each provider request, including retries and provider fallback. */
export async function assertCurrentExternalAiConsent(signal?: AbortSignal) {
  await consentScope.getStore()?.(signal);
}
