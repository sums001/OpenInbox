// JMAP HTTP router mounted at /api/jmap (and /.well-known/jmap -> /api/jmap/session).
import { Hono } from 'hono';
import type { AppBindings } from '../types';
import { RAW_D1_MAX_BYTES } from '../../shared/constants';
import { currentKey } from '../auth/api-key';
import { currentUser } from '../auth/middleware';
import { HttpError } from '../lib/errors';
import { logError } from '../lib/log';
import { loadJmapAccounts } from '../jmap/accounts';
import { downloadBlob, readBodyWithLimit, uploadBlob } from '../jmap/blobs';
import {
  handleEmailChanges,
  handleEmailGet,
  handleEmailImport,
  handleEmailQuery,
  handleEmailQueryChanges,
  handleEmailSet,
} from '../jmap/email';
import {
  handleMailboxChanges,
  handleMailboxGet,
  handleMailboxQuery,
  handleMailboxQueryChanges,
  handleMailboxSet,
} from '../jmap/mailbox';
import {
  handleIdentityChanges,
  handleIdentityGet,
  handleSubmissionChanges,
  handleSubmissionGet,
  handleSubmissionQuery,
  handleSubmissionQueryChanges,
  handleSubmissionSet,
} from '../jmap/submission';
import { handleThreadChanges, handleThreadGet } from '../jmap/thread';
import {
  CAP_CORE,
  CAP_MAIL,
  CAP_SUBMISSION,
  MAX_CALLS_IN_REQUEST,
  MAX_OBJECTS_IN_GET,
  MAX_OBJECTS_IN_SET,
  MAX_SIZE_REQUEST,
  JmapMethodError,
  resolveArgs,
  SUPPORTED_CAPABILITIES,
  type Invocation,
  type JsonObject,
} from '../jmap/types';

export const jmap = new Hono<AppBindings>();

jmap.get('/session', async (c) => {
  const user = currentUser(c);
  const key = currentKey(c);
  const { accounts, primaryAccountId } = await loadJmapAccounts(c);
  const primary = accounts.find((a) => a.id === primaryAccountId);
  const origin = new URL(c.req.url).origin;
  const maxUpload = c.get('settings').storageMode === 'r2' ? 20 * 1024 * 1024 : RAW_D1_MAX_BYTES;
  const sessionState = accounts.map((a) => `${a.id}=${a.state}`).join(';') || '0';

  const accountMap: Record<string, JsonObject> = {};
  for (const a of accounts) {
    const isReadOnly = !a.canModify && !a.canSend;
    accountMap[a.id] = {
      name: a.name,
      isPersonal: a.isPersonal,
      isReadOnly,
      accountCapabilities: {
        [CAP_CORE]: {},
        [CAP_MAIL]: {
          maxMailboxesPerEmail: null,
          maxMailboxDepth: a.mode === 'unified' && a.mailboxes.length > 1 ? 3 : 2,
          maxSizeMailboxName: 60,
          maxSizeAttachmentsPerEmail: maxUpload,
          emailQuerySortOptions: ['receivedAt', 'sentAt', 'size', 'from', 'to', 'subject', 'hasKeyword', 'allInThreadHaveKeyword'],
          mayCreateTopLevelMailbox: a.canModify,
        },
        [CAP_SUBMISSION]: {
          maxDelayedSend: 365 * 24 * 3600,
          submissionExtensions: {},
        },
      },
    };
  }

  return c.json({
    capabilities: {
      [CAP_CORE]: {
        maxSizeUpload: maxUpload,
        maxConcurrentUpload: 4,
        maxSizeRequest: MAX_SIZE_REQUEST,
        maxConcurrentRequests: 4,
        maxCallsInRequest: MAX_CALLS_IN_REQUEST,
        maxObjectsInGet: MAX_OBJECTS_IN_GET,
        maxObjectsInSet: MAX_OBJECTS_IN_SET,
        collationAlgorithms: ['i;ascii-numeric', 'i;ascii-casemap', 'i;octet'],
      },
      [CAP_MAIL]: {},
      [CAP_SUBMISSION]: {},
    },
    accounts: accountMap,
    primaryAccounts: primaryAccountId
      ? {
          [CAP_CORE]: primaryAccountId,
          [CAP_MAIL]: primaryAccountId,
          [CAP_SUBMISSION]: primaryAccountId,
        }
      : {},
    username: key.jmapLoginAddress ?? primary?.name ?? user.email,
    apiUrl: `${origin}/api/jmap`,
    downloadUrl: `${origin}/api/jmap/download/{accountId}/{blobId}/{name}?type={type}`,
    uploadUrl: `${origin}/api/jmap/upload/{accountId}`,
    eventSourceUrl: null,
    state: sessionState,
  });
});

jmap.post('/', async (c) => {
  const contentLength = Number(c.req.header('content-length') ?? 0);
  if (Number.isFinite(contentLength) && contentLength > MAX_SIZE_REQUEST) {
    return new Response(
      JSON.stringify({ type: 'urn:ietf:params:jmap:error:limit', status: 413, detail: 'Request body exceeds maxSizeRequest.' }),
      { status: 413, headers: { 'Content-Type': 'application/problem+json' } },
    );
  }
  const rawBytes = await readBodyWithLimit(c.req.raw, MAX_SIZE_REQUEST);
  if (rawBytes === 'too_large') {
    return new Response(
      JSON.stringify({ type: 'urn:ietf:params:jmap:error:limit', status: 413, detail: 'Request body exceeds maxSizeRequest.' }),
      { status: 413, headers: { 'Content-Type': 'application/problem+json' } },
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(rawBytes));
  } catch {
    return new Response(
      JSON.stringify({ type: 'urn:ietf:params:jmap:error:notJSON', status: 400, detail: 'Request body must be valid JSON.' }),
      { status: 400, headers: { 'Content-Type': 'application/problem+json' } },
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return new Response(
      JSON.stringify({ type: 'urn:ietf:params:jmap:error:notRequest', status: 400, detail: 'Request body must be a JSON object.' }),
      { status: 400, headers: { 'Content-Type': 'application/problem+json' } },
    );
  }
  const body = parsed as JsonObject;

  const using = Array.isArray(body.using) ? body.using : null;
  const methodCalls = Array.isArray(body.methodCalls) ? body.methodCalls : null;
  if (!using || !methodCalls) {
    return new Response(
      JSON.stringify({ type: 'urn:ietf:params:jmap:error:notRequest', status: 400, detail: 'Request must include "using" and "methodCalls".' }),
      { status: 400, headers: { 'Content-Type': 'application/problem+json' } },
    );
  }
  for (const cap of using) {
    if (typeof cap !== 'string' || !SUPPORTED_CAPABILITIES.has(cap)) {
      return new Response(
        JSON.stringify({ type: 'urn:ietf:params:jmap:error:unknownCapability', status: 400, detail: `Unknown capability: ${String(cap)}` }),
        { status: 400, headers: { 'Content-Type': 'application/problem+json' } },
      );
    }
  }
  if (methodCalls.length > 16) {
    return new Response(
      JSON.stringify({ type: 'urn:ietf:params:jmap:error:limit', status: 400, detail: 'At most 16 methodCalls are allowed per request.' }),
      { status: 400, headers: { 'Content-Type': 'application/problem+json' } },
    );
  }

  const createdIds: Record<string, string> =
    body.createdIds && typeof body.createdIds === 'object' && !Array.isArray(body.createdIds)
      ? { ...(body.createdIds as Record<string, string>) }
      : {};
  const methodResponses: Invocation[] = [];

  for (const rawCall of methodCalls) {
    if (!Array.isArray(rawCall) || rawCall.length !== 3 || typeof rawCall[0] !== 'string' || typeof rawCall[2] !== 'string') {
      methodResponses.push(['error', { type: 'invalidArguments', description: 'Invalid methodCall tuple.' }, '']);
      continue;
    }
    const [method, rawArgs, callId] = rawCall as Invocation;
    try {
      const args = resolveArgs(rawArgs && typeof rawArgs === 'object' ? rawArgs : {}, methodResponses);
      switch (method) {
        case 'Core/echo':
          methodResponses.push([method, args, callId]);
          break;
        case 'Mailbox/get':
          methodResponses.push([method, await handleMailboxGet(c, args), callId]);
          break;
        case 'Mailbox/changes':
          methodResponses.push([method, await handleMailboxChanges(c, args), callId]);
          break;
        case 'Mailbox/query':
          methodResponses.push([method, await handleMailboxQuery(c, args), callId]);
          break;
        case 'Mailbox/queryChanges':
          methodResponses.push([method, await handleMailboxQueryChanges(c, args), callId]);
          break;
        case 'Mailbox/set':
          methodResponses.push([method, await handleMailboxSet(c, args, createdIds), callId]);
          break;
        case 'Thread/get':
          methodResponses.push([method, await handleThreadGet(c, args), callId]);
          break;
        case 'Thread/changes':
          methodResponses.push([method, await handleThreadChanges(c, args), callId]);
          break;
        case 'Email/get':
          methodResponses.push([method, await handleEmailGet(c, args), callId]);
          break;
        case 'Email/changes':
          methodResponses.push([method, await handleEmailChanges(c, args), callId]);
          break;
        case 'Email/query':
          methodResponses.push([method, await handleEmailQuery(c, args), callId]);
          break;
        case 'Email/queryChanges':
          methodResponses.push([method, await handleEmailQueryChanges(c, args), callId]);
          break;
        case 'Email/set':
          methodResponses.push([method, await handleEmailSet(c, args, createdIds), callId]);
          break;
        case 'Email/import':
          methodResponses.push([method, await handleEmailImport(c, args, createdIds), callId]);
          break;
        case 'Identity/get':
          methodResponses.push([method, await handleIdentityGet(c, args), callId]);
          break;
        case 'Identity/changes':
          methodResponses.push([method, await handleIdentityChanges(c, args), callId]);
          break;
        case 'EmailSubmission/get':
          methodResponses.push([method, await handleSubmissionGet(c, args), callId]);
          break;
        case 'EmailSubmission/changes':
          methodResponses.push([method, await handleSubmissionChanges(c, args), callId]);
          break;
        case 'EmailSubmission/query':
          methodResponses.push([method, await handleSubmissionQuery(c, args), callId]);
          break;
        case 'EmailSubmission/queryChanges':
          methodResponses.push([method, await handleSubmissionQueryChanges(c, args), callId]);
          break;
        case 'EmailSubmission/set': {
          const { response, extraResponses } = await handleSubmissionSet(c, args, createdIds, callId);
          methodResponses.push([method, response, callId], ...extraResponses);
          break;
        }
        default:
          methodResponses.push(['error', { type: 'unknownMethod', description: `Unknown method: ${method}` }, callId]);
      }
    } catch (e) {
      if (e instanceof JmapMethodError) {
        methodResponses.push(['error', { type: e.type, ...(e.message !== e.type ? { description: e.message } : {}), ...(e.extra ?? {}) }, callId]);
      } else if (e instanceof HttpError) {
        const type = e.status === 429 ? 'limit' : e.status === 403 ? 'forbidden' : e.status === 404 ? 'notFound' : 'serverFail';
        methodResponses.push(['error', { type, description: e.message }, callId]);
      } else {
        logError('jmap.method_failed', e, { method, callId });
        methodResponses.push(['error', { type: 'serverFail', description: 'Internal server error.' }, callId]);
      }
    }
  }

  const { accounts } = await loadJmapAccounts(c);
  const sessionState = accounts.map((a) => `${a.id}=${a.state}`).join(';') || '0';
  return c.json({ methodResponses, createdIds, sessionState });
});

jmap.get('/download/:accountId/:blobId/:name', downloadBlob);
jmap.get('/download/:accountId/:blobId', downloadBlob);
jmap.post('/upload/:accountId', uploadBlob);
