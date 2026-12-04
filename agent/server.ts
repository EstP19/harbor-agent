import '../lib/runtime-env.ts';
import {handleRadiologyReportHttp} from './capabilities/health-radiology-report/handler.ts';
// Polyfills para compatibilidad de librerías de renderizado en Node.js / Vercel Serverless
if (typeof (globalThis as any).DOMMatrix === 'undefined') {
  (globalThis as any).DOMMatrix = class DOMMatrix {};
}
if (typeof (globalThis as any).ImageData === 'undefined') {
  (globalThis as any).ImageData = class ImageData {};
}
if (typeof (globalThis as any).Path2D === 'undefined') {
  (globalThis as any).Path2D = class Path2D {};
}

import http from 'node:http';
import ocrTool from './tools/ocr-tool.ts';
import vectorTool from './tools/vector-tool.ts';
import ingestTool from './tools/ingest-tool.ts';
import { handleMedicationExplanation, handleConditionExplanation } from '../lib/routes.ts';
import {
  EXTERNAL_AI_OCR, EXTERNAL_AI_QUESTIONS, EXTERNAL_AI_HEALTH_TOPICS, EXTERNAL_AI_CONSULTATION_REVIEW,
  ExternalAiConsentError, withExternalAiConsent,
} from '../lib/external-ai-consent.ts';
import { generateAiJsonResponse } from '../lib/ai-provider.ts';
import { query } from '../lib/db.ts';
import { readDetailedExplanationBody } from './capabilities/health-detailed-explanation/route.ts';
import { verifyHealthServiceAuthorization } from './capabilities/health-detailed-explanation/service-auth.ts';
import { handleHealthLabExplanationHttpRequest } from './capabilities/health-lab-explanation/route.ts';
import { handleLabKbAnalysisHttp } from './capabilities/health-lab-kb-analysis/route.ts';
import { handleHealthImagingExplanationHttpRequest } from './capabilities/health-imaging-explanation/route.ts';
import { handleImagingKbAnalysisHttp } from './capabilities/health-imaging-kb-analysis/route.ts';
import { handleFunctionalKbAnalysisHttp } from './capabilities/health-functional-kb-analysis/route.ts';
import { extractFunctionalText } from './extractors/functional-text-extractor.ts';
import { createDoctorQuestionsHandler } from './capabilities/health-doctor-questions/handler.ts';
import { doctorQuestionsJsonSchema } from './capabilities/health-doctor-questions/schema.ts';
import { PostgresDoctorQuestionsReservation } from './capabilities/health-doctor-questions/reservation.ts';
import { handleDoctorQuestionsHttpRequest, readDoctorQuestionsBody } from './capabilities/health-doctor-questions/route.ts';
import { handleConsultationReviewRequest } from './capabilities/health-consultation-review/handler.ts';
import { handleHealthImageOcr } from './capabilities/health-ocr/image-handler.ts';
import { handleChatGptPlan } from './capabilities/chatgpt-plan/route.ts';

const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 2000;
const HOST = process.env.HOST || '0.0.0.0';

const doctorQuestionsHandler = createDoctorQuestionsHandler({
  reservation: new PostgresDoctorQuestionsReservation({ query }),
  completion: async (prompt, signal) => {
    const result = await generateAiJsonResponse({ ...prompt, geminiModel: 'gemini-3.1-flash-lite', temperature: 0.2, signal, jsonSchema:doctorQuestionsJsonSchema });
    if (!result?.parsed) throw new Error('questions unavailable');
    return result.parsed;
  },
});

async function readBody(req: any): Promise<any> {
  if (req.body) {
    return typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
  }
  return new Promise((resolve, reject) => {
    let text = '';
    req.on('data', (chunk: any) => {
      text += chunk;
    });
    req.on('end', () => {
      try {
        resolve(text ? JSON.parse(text) : {});
      } catch {
        resolve({});
      }
    });
    req.on('error', (err: any) => reject(err));
  });
}

function sendConsentFailure(res: http.ServerResponse, error: unknown, legacy = false) {
  if (!(error instanceof ExternalAiConsentError)) return false;
  const status = error.code === 'HEALTH_AI_CONSENT_REQUIRED' ? 403 : 503;
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(legacy ? { success: false, code: error.code } : { ok: false, code: error.code }));
  return true;
}

export async function handleRequest(req: http.IncomingMessage, res: http.ServerResponse) {
  const url = req.url ? new URL(req.url, 'http://127.0.0.1').pathname : '';
  if (await handleChatGptPlan(req,res,url)) return;
  res.setHeader('X-Harbor-Agent-Revision', process.env.VERCEL_GIT_COMMIT_SHA?.slice(0, 12) || 'standalone');
  // CORS Headers
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  if (req.method === 'POST' && url === '/api/capabilities/health-image-ocr') {
    if (!verifyHealthServiceAuthorization(req.headers.authorization)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: 'HEALTH_OCR_UNAUTHORIZED' }));
      return;
    }

    const body = await readBody(req).catch(() => null);
    if (typeof body?.documentContent !== 'string' || !body.documentContent.trim()) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: 'HEALTH_OCR_INVALID_DOCUMENT' }));
      return;
    }

    try {
      const data = await withExternalAiConsent(
        req.headers['x-harbor-subject-id'], EXTERNAL_AI_OCR,
        () => handleHealthImageOcr({
          documentContent: body.documentContent,
          documentType: typeof body.documentType === 'string' ? body.documentType : undefined,
          mimeType: typeof body.mimeType === 'string' ? body.mimeType : undefined,
        }),
      );
      res.writeHead(data ? 200 : 503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data ? { success: true, data } : { success: false, error: 'HEALTH_OCR_UNAVAILABLE' }));
    } catch (error) {
      if (sendConsentFailure(res, error, true)) return;
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: 'HEALTH_OCR_UNAVAILABLE' }));
    }
    return;
  }

  if (req.method === 'POST' && url === '/api/capabilities/health-ocr') {
    if (!verifyHealthServiceAuthorization(req.headers.authorization)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, code: 'HEALTH_OCR_UNAUTHORIZED' }));
      return;
    }
    try {
      const body = await readBody(req);
      console.log(`\n[harbor-agent :${PORT}] 📥 Recibida solicitud OCR para documentType: ${body.documentType}`);

      const functional = ['functions', 'functional', 'apple_health', 'functionele_onderzoeken'].includes(String(body.documentType).toLowerCase().trim());
      const input = {
        documentContent: body.documentContent || '',
        documentType: body.documentType || 'primary_ocr',
        mimeType: body.mimeType,
      };
      const result = functional
        ? await extractFunctionalText(input)
        : await withExternalAiConsent<{ documentCategory?: string; extractedText?: string; observations?: unknown[] }>(
          req.headers['x-harbor-subject-id'], EXTERNAL_AI_OCR, () => (ocrTool.execute as any)(input),
        );

      console.log(`[harbor-agent :${PORT}] 🤖 JSON Generado con Éxito (${result.observations?.length || 0} observaciones extraídas):`);
      console.log(JSON.stringify({category:result.documentCategory,characters:result.extractedText?.length,observations:result.observations?.length}));

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, data: result }));
    } catch (err: any) {
      if (sendConsentFailure(res, err, true)) return;
      console.error(`[harbor-agent :${PORT}] Error en health-ocr:`, err);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: err?.message || 'Error en OCR' }));
    }
    return;
  }

  if (req.method === 'POST' && url === '/api/capabilities/vector-search') {
    try {
      const body = await readBody(req);
      const result = await (vectorTool.execute as any)(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, data: result }));
    } catch (err: any) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: err?.message || 'Error en vector-search' }));
    }
    return;
  }

  if (req.method === 'POST' && url === '/api/capabilities/health-doctor-questions') {
    if (!verifyHealthServiceAuthorization(req.headers.authorization)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, code: 'DOCTOR_QUESTIONS_UNAUTHORIZED' }));
      return;
    }
    const body = await readDoctorQuestionsBody(req);
    if (!body.ok) {
      res.writeHead(body.code === 'DOCTOR_QUESTIONS_PAYLOAD_TOO_LARGE' ? 413 : 400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, code: body.code }));
      return;
    }
    try {
      const result = await handleDoctorQuestionsHttpRequest({
        authorization: req.headers.authorization,
        bodyText: body.bodyText,
        handler: value => withExternalAiConsent(
          req.headers['x-harbor-subject-id'], EXTERNAL_AI_QUESTIONS, () => doctorQuestionsHandler(value),
        ),
      });
      res.writeHead(result.statusCode, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result.body));
    } catch (error) {
      if (!sendConsentFailure(res, error)) throw error;
    }
    return;
  }

  if (req.method === 'POST' && url === '/api/capabilities/health-consultation-review') {
    console.log(`\n[harbor-agent :${PORT}] 📥 Recibida petición POST /api/capabilities/health-consultation-review`);
    if (!verifyHealthServiceAuthorization(req.headers.authorization)) {
      console.warn(`[harbor-agent :${PORT}] ⛔ No autorizado en health-consultation-review`);
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, code: 'UNAUTHORIZED' }));
      return;
    }

    try {
      const body = await readDetailedExplanationBody(req);
      if (!body.ok) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, code: body.code }));
        return;
      }
      const payload = JSON.parse(body.bodyText);
      const result = await withExternalAiConsent(
        req.headers['x-harbor-subject-id'], EXTERNAL_AI_CONSULTATION_REVIEW,
        () => handleConsultationReviewRequest(payload),
      );
      const statusCode = result.ok ? 200 : 400;
      res.writeHead(statusCode, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
    } catch (err: any) {
      if (sendConsentFailure(res, err)) return;
      console.error(`[harbor-agent :${PORT}] 💥 Error en health-consultation-review:`, err?.message || err);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: err?.message || 'internal error' }));
    }
    return;
  }

  if (req.method === 'POST' && url === '/api/capabilities/health-lab-kb-analysis') {
    try {
      const result = await handleLabKbAnalysisHttp({ authorization: req.headers.authorization, body: await readBody(req),
        completion: prompt => generateAiJsonResponse({ ...prompt, temperature: 0 }),
      });
      res.writeHead(result.statusCode, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result.body));
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, code: 'LAB_KB_ANALYSIS_REQUEST_INVALID' }));
    }
    return;
  }

  if (req.method === 'POST' && url === '/api/capabilities/health-lab-explanation') {
    try {
      const body = await readBody(req);
      const result = await handleHealthLabExplanationHttpRequest({
        authorization: req.headers.authorization,
        bodyText: JSON.stringify(body),
        traceId: Array.isArray(req.headers['x-harbor-trace-id'])
          ? req.headers['x-harbor-trace-id'][0]
          : req.headers['x-harbor-trace-id'],
      });
      res.writeHead(result.statusCode, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result.body));
    } catch (err: any) {
      console.error(`[harbor-agent :${PORT}] Error en health-lab-explanation:`, err?.message || err);
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, code: 'HEALTH_LAB_EXPLANATION_REQUEST_REJECTED' }));
    }
    return;
  }

  if (req.method === 'POST' && url === '/api/capabilities/health-imaging-kb-analysis') {
    try {
      const result = await handleImagingKbAnalysisHttp({
        authorization: req.headers.authorization, body: await readBody(req),
        completion: async prompt => generateAiJsonResponse({ ...prompt, temperature: 0 }),
      });
      res.writeHead(result.statusCode, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result.body));
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, code: 'IMAGING_KB_ANALYSIS_REQUEST_INVALID' }));
    }
    return;
  }

  if (req.method === 'POST' && url === '/api/capabilities/health-functional-kb-analysis') {
    try {
      const result = await handleFunctionalKbAnalysisHttp({
        authorization: req.headers.authorization,
        body: await readBody(req),
        completion: async prompt => generateAiJsonResponse({ ...prompt, temperature: 0 }),
      });
      res.writeHead(result.statusCode, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result.body));
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, code: 'FUNCTIONAL_KB_ANALYSIS_REQUEST_INVALID' }));
    }
    return;
  }

  if(req.method==='POST' && url==='/api/capabilities/health-radiology-report') {
    try {
      const body=await readDetailedExplanationBody(req);
      if(!body.ok){res.writeHead(413,{'Content-Type':'application/json'});res.end(JSON.stringify({ok:false,code:'PAYLOAD_TOO_LARGE'}));return;}
      const result=await handleRadiologyReportHttp({authorization:req.headers.authorization,payload:JSON.parse(body.bodyText)});
      res.writeHead(result.statusCode,{'Content-Type':'application/json'});res.end(JSON.stringify(result.body));
    }catch{res.writeHead(503,{'Content-Type':'application/json'});res.end(JSON.stringify({ok:false,code:'RADIOLOGY_REPORT_UNAVAILABLE'}));}
    return;
  }

  if (req.method === 'POST' && url === '/api/capabilities/health-imaging-explanation') {
    try {
      const body = await readBody(req);
      const result = await handleHealthImagingExplanationHttpRequest({
        authorization: req.headers.authorization,
        bodyText: JSON.stringify(body),
        traceId: Array.isArray(req.headers['x-harbor-trace-id'])
          ? req.headers['x-harbor-trace-id'][0]
          : req.headers['x-harbor-trace-id'],
      });
      res.writeHead(result.statusCode, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result.body));
    } catch (err: any) {
      console.error(`[harbor-agent :${PORT}] Error en health-imaging-explanation:`, err?.message || err);
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, code: 'HEALTH_IMAGING_EXPLANATION_REQUEST_REJECTED' }));
    }
    return;
  }

  if (req.method === 'POST' && (
    url === '/api/capabilities/health-detailed-explanation' || url === '/api/capabilities/health-detailed-explanation-batch'
  )) {
    res.writeHead(410, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ ok: false, code: 'DETAILED_EXPLANATION_RETIRED' }));
    return;
  }

  if (req.method === 'POST' && url === '/api/capabilities/health-marker-explanation') {
    res.writeHead(410, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ success: false, code: 'HEALTH_MARKER_EXPLANATION_RETIRED' }));
    return;
  }

  if (req.method === 'POST' && (
    url === '/api/capabilities/health-medication-explanation' || url === '/api/capabilities/health-condition-explanation'
  )) {
    if (!verifyHealthServiceAuthorization(req.headers.authorization)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, code: 'HEALTH_TOPIC_EXPLANATION_UNAUTHORIZED' }));
      return;
    }
    try {
      const body = await readBody(req);
      const result = await withExternalAiConsent(
        req.headers['x-harbor-subject-id'], EXTERNAL_AI_HEALTH_TOPICS,
        async () => url === '/api/capabilities/health-medication-explanation'
          ? handleMedicationExplanation(body)
          : handleConditionExplanation(body),
      );
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, data: result }));
    } catch (error) {
      if (sendConsentFailure(res, error, true)) return;
      console.error(`[harbor-agent :${PORT}] Error en explicación de tema de salud`, error);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, code: 'HEALTH_TOPIC_EXPLANATION_FAILED' }));
    }
    return;
  }

  if (req.method === 'POST' && url === '/api/capabilities/vector-ingest') {
    let bodyText = '';
    req.on('data', (chunk) => {
      bodyText += chunk;
    });

    req.on('end', async () => {
      try {
        const body = JSON.parse(bodyText || '{}');
        const result = await (ingestTool.execute as any)(body);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, data: result }));
      } catch (err: any) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Endpoint no encontrado en harbor-agent.' }));
}

export const server = http.createServer(handleRequest);

if (!process.env.VERCEL) {
  server.listen(PORT, HOST, () => {
    console.log(`✓ Servidor HTTP REST de harbor-agent iniciado en http://${HOST}:${PORT}`);
  });
}
