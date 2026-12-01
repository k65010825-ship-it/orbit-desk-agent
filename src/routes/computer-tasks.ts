import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createHash } from 'node:crypto';
import { Hono } from 'hono';
import { z } from 'zod';
import { authMiddleware } from '../middleware/auth.js';
import {
  assignWorkspaceAgentProfile,
  createAgent,
  getAgentProfileForUser,
  getRegisteredGroup,
  setRegisteredGroup,
} from '../db.js';
import { STORE_DIR } from '../config.js';
import {
  blockProductRuntime,
  touchProductRuntimeRevision,
} from '../personal-agent/product-runtime-store.js';
import { computerConnectionRevision } from '../runtime-config.js';
import { productModelConfiguration } from '../personal-agent/product-model.js';
import {
  assertComputerTaskExecutionAuthority,
  imageConsentScope,
} from '../personal-agent/computer-tasks/authority.js';
import { canAccessGroup, type Variables } from '../web-context.js';
import {
  authorizePrivateCollaboration,
  authorizePrivateIntentStop,
} from '../personal-agent/collaboration/policy.js';
import { getCollaborationChild } from '../personal-agent/collaboration/store.js';
import { readLocalComputer } from '../personal-agent/computer-resources/local-device.js';
import {
  acquireScreenControlLease,
  readScreenLeaseSummary,
  revokeHumanScreenControlOnResume,
  ScreenLeaseError,
  type ScreenControlLeaseGrant,
} from '../personal-agent/computer-resources/screen-lease.js';
import { cancelDeviceCommand } from '../personal-agent/device-store.js';
import { cancelComputerTaskMcpApprovals } from '../personal-agent/mcp-approval-store.js';
import { stopOwnedComputerTaskIntent } from '../personal-agent/computer-tasks/intent-store.js';
import {
  ComputerTaskDeviceDisconnectedError,
  ComputerTaskNeedsConfigurationError,
  fenceComputerTaskExecution,
  hasActiveComputerTaskWaiter,
  pauseComputerTaskForTakeover,
  readComputerTaskExecution,
  resumeComputerTaskFromTakeover,
} from '../personal-agent/computer-tasks/execution-store.js';

import {
  assertComputerTaskStartAdmission,
  bindComputerTaskRequestModel,
  computerTaskImageConsent,
  provisionComputerTaskSession,
  listComputerTaskRequests,
  readComputerTaskRequestModel,
  reserveComputerTaskStart,
  readComputerTaskNativeLease,
  readComputerTaskNativeAbort,
  readComputerTaskStart,
  revokeComputerTaskImageConsent,
  settleComputerTaskNativeLease,
  stopComputerTaskRequest,
} from '../personal-agent/computer-tasks/request-store.js';

const router = new Hono<{ Variables: Variables }>();

const body = z.strictObject({ userIntent: z.literal('stop') });

// These endpoints only display and cancel inert owner requests. Listing never
// creates a task or grants image/device/model permission.
router.get(
  '/:jid/sessions/:sessionId/computer-task-requests',
  authMiddleware,
  (c) => {
    c.header('Cache-Control', 'private, no-store');
    const user = c.get('user');
    const jid = c.req.param('jid');
    const session = c.req.param('sessionId');
    const workspace = getRegisteredGroup(jid);
    if (!workspace || !canAccessGroup(user, { ...workspace, jid }))
      return c.json({ error: 'Session not found' }, 404);
    try {
      const root = authorizePrivateCollaboration(session, user.id, true);
      if (root.workspace_jid !== jid || getCollaborationChild(session))
        throw new Error('Session not found');
      return c.json({
        requests: listComputerTaskRequests(user.id, session, Date.now()),
      });
    } catch {
      return c.json({ error: 'Session not found' }, 404);
    }
  },
);
router.post(
  '/:jid/sessions/:sessionId/computer-task-requests/:requestId/stop',
  authMiddleware,
  async (c) => {
    c.header('Cache-Control', 'private, no-store');
    const user = c.get('user');
    const jid = c.req.param('jid');
    const session = c.req.param('sessionId');
    const workspace = getRegisteredGroup(jid);
    if (!workspace || !canAccessGroup(user, { ...workspace, jid }))
      return c.json({ error: 'ComputerTask not found' }, 404);
    if (!body.safeParse(await c.req.json().catch(() => null)).success)
      return c.json({ error: 'Invalid stop request' }, 400);
    try {
      const root = authorizePrivateIntentStop(session, user.id);
      if (root.workspace_jid !== jid || getCollaborationChild(session))
        throw new Error('Session not found');
      const requestId = c.req.param('requestId');
      const result = stopComputerTaskRequest(user.id, session, requestId);
      const lease = readComputerTaskNativeLease(user.id, session, requestId);
      if (!lease) return c.json(result);
      let receipt = readComputerTaskNativeAbort(user.id, session, requestId);
      if (!receipt) {
        try {
          const service = (
            await import('../personal-agent/product-runtime.js')
          ).getProductRuntimeService();
          receipt = await service.abortComputerTaskLease(
            user.id,
            session,
            requestId,
          );
        } catch {
          receipt = readComputerTaskNativeAbort(user.id, session, requestId);
        }
      }
      return c.json({
        ...result,
        nativeAbort:
          receipt?.outcome === 'marked'
            ? ('requested' as const)
            : receipt?.outcome === 'terminal'
              ? ('already_terminal' as const)
              : ('uncertain' as const),
      });
    } catch {
      return c.json({ error: 'ComputerTask not found' }, 404);
    }
  },
);

// A historical selection is reviewable but cannot establish live authority.
router.get(
  '/:jid/sessions/:sessionId/computer-task-requests/:requestId/model',
  authMiddleware,
  (c) => {
    c.header('Cache-Control', 'private, no-store');
    const user = c.get('user');
    const jid = c.req.param('jid');
    const session = c.req.param('sessionId');
    const workspace = getRegisteredGroup(jid);
    if (!workspace || !canAccessGroup(user, { ...workspace, jid }))
      return c.json({ error: 'ComputerTask not found' }, 404);
    try {
      const root = authorizePrivateCollaboration(session, user.id, true);
      if (root.workspace_jid !== jid || getCollaborationChild(session))
        throw new Error('Session unavailable');
      return c.json({
        model: readComputerTaskRequestModel(
          user.id,
          session,
          c.req.param('requestId'),
        ),
      });
    } catch {
      return c.json({ error: 'ComputerTask not found' }, 404);
    }
  },
);

// A model selection is a frozen receipt, not image consent or execution.
router.post(
  '/:jid/sessions/:sessionId/computer-task-requests/:requestId/model',
  authMiddleware,
  async (c) => {
    c.header('Cache-Control', 'private, no-store');
    const user = c.get('user');
    const jid = c.req.param('jid');
    const session = c.req.param('sessionId');
    const workspace = getRegisteredGroup(jid);
    if (!workspace || !canAccessGroup(user, { ...workspace, jid }))
      return c.json({ error: 'ComputerTask not found' }, 404);
    const parsed = z
      .strictObject({ profileId: z.string().min(1).max(256) })
      .safeParse(await c.req.json().catch(() => null));
    if (!parsed.success)
      return c.json({ error: 'Invalid model selection' }, 400);
    try {
      const result = bindComputerTaskRequestModel(
        user.id,
        session,
        c.req.param('requestId'),
        () => {
          const root = authorizePrivateCollaboration(session, user.id, true);
          if (root.workspace_jid !== jid || getCollaborationChild(session))
            throw new Error('Session unavailable');
          const profile = getAgentProfileForUser(
            parsed.data.profileId,
            user.id,
          );
          if (!profile?.model_config_id)
            throw new Error('Explicit owned model configuration required');
          const revision = computerConnectionRevision(profile.model_config_id);
          const model = productModelConfiguration(
            jid,
            profile.model_config_id,
            { readOnly: true },
          );
          if (
            !model.visionInput ||
            computerConnectionRevision(model.id) !== revision
          )
            throw new Error('Model unavailable');
          const configurationDigest = createHash('sha256')
            .update(
              JSON.stringify({
                id: model.id,
                api: model.api,
                baseUrl: model.baseUrl,
                modelId: model.modelId,
                maxOutputTokens: model.maxOutputTokens,
                visionInput: model.visionInput,
              }),
            )
            .digest('hex');
          return {
            profileId: profile.id,
            profileIdentityHash: profile.identity_hash,
            providerId: model.id,
            modelId: model.modelId,
            connectionRevision: revision,
            configurationDigest,
          };
        },
      );
      return c.json(result);
    } catch {
      return c.json({ error: 'ComputerTask model selection unavailable' }, 409);
    }
  },
);

// This is an owner image-disclosure decision scoped to the frozen proposal and
// existing grant. It is not device authority or admission to execution.
router.get(
  '/:jid/sessions/:sessionId/computer-task-requests/:requestId/image-consent',
  authMiddleware,
  (c) => {
    c.header('Cache-Control', 'private, no-store');
    const user = c.get('user'),
      jid = c.req.param('jid'),
      session = c.req.param('sessionId');
    const workspace = getRegisteredGroup(jid);
    if (!workspace || !canAccessGroup(user, { ...workspace, jid }))
      return c.json({ error: 'ComputerTask not found' }, 404);
    const consent = z
      .string()
      .min(1)
      .max(256)
      .safeParse(c.req.query('deviceConsentId'));
    if (!consent.success)
      return c.json({ error: 'Invalid Computer selection' }, 400);
    try {
      return c.json(
        computerTaskImageConsent({
          ownerId: user.id,
          sessionId: session,
          requestId: c.req.param('requestId'),
          resolve: (request, model) =>
            imageConsentScope(
              jid,
              session,
              user.id,
              consent.data,
              request,
              model,
            ),
        }),
      );
    } catch {
      return c.json({ error: 'ComputerTask image consent unavailable' }, 409);
    }
  },
);
router.post(
  '/:jid/sessions/:sessionId/computer-task-requests/:requestId/image-consent',
  authMiddleware,
  async (c) => {
    c.header('Cache-Control', 'private, no-store');
    const user = c.get('user'),
      jid = c.req.param('jid'),
      session = c.req.param('sessionId');
    const workspace = getRegisteredGroup(jid);
    if (!workspace || !canAccessGroup(user, { ...workspace, jid }))
      return c.json({ error: 'ComputerTask not found' }, 404);
    const data = z
      .strictObject({
        deviceConsentId: z.string().min(1).max(256),
        digest: z.string().regex(/^[a-f0-9]{64}$/),
        decision: z.enum(['allow', 'deny']),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!data.success)
      return c.json({ error: 'Invalid image consent decision' }, 400);
    try {
      return c.json(
        computerTaskImageConsent({
          ownerId: user.id,
          sessionId: session,
          requestId: c.req.param('requestId'),
          resolve: (request, model) =>
            imageConsentScope(
              jid,
              session,
              user.id,
              data.data.deviceConsentId,
              request,
              model,
            ),
          response: { digest: data.data.digest, decision: data.data.decision },
        }),
      );
    } catch {
      return c.json({ error: 'ComputerTask image consent unavailable' }, 409);
    }
  },
);

// Independent revocation is available even after a request expires or its
// runtime is blocked. It fences any active image-dependent native lease but
// never changes the existing device grant.
router.post(
  '/:jid/sessions/:sessionId/computer-task-requests/:requestId/image-consent/revoke',
  authMiddleware,
  async (c) => {
    c.header('Cache-Control', 'private, no-store');
    const user = c.get('user'),
      jid = c.req.param('jid'),
      session = c.req.param('sessionId');
    const workspace = getRegisteredGroup(jid);
    if (!workspace || !canAccessGroup(user, { ...workspace, jid }))
      return c.json({ error: 'ComputerTask not found' }, 404);
    const parsed = z
      .strictObject({ userIntent: z.literal('revoke_image_consent') })
      .safeParse(await c.req.json().catch(() => null));
    if (!parsed.success)
      return c.json({ error: 'Invalid image consent revocation' }, 400);
    try {
      const root = authorizePrivateIntentStop(session, user.id);
      if (root.workspace_jid !== jid || getCollaborationChild(session))
        throw new Error('Session unavailable');
      const requestId = c.req.param('requestId');
      const result = revokeComputerTaskImageConsent(
        user.id,
        session,
        requestId,
      );
      if (
        readComputerTaskNativeLease(user.id, session, requestId)?.state ===
        'stopped'
      ) {
        try {
          const service = (
            await import('../personal-agent/product-runtime.js')
          ).getProductRuntimeService();
          await service.abortComputerTaskLease(user.id, session, requestId);
        } catch {
          /* The consent fence remains authoritative; native abort may be uncertain. */
        }
      }
      return c.json(result);
    } catch {
      return c.json({ error: 'ComputerTask not found' }, 404);
    }
  },
);

// Provision an isolated, blocked Product Session after an explicit owner
// request and matching image consent. It cannot receive input until a later
// native-lease admission path is implemented.
router.post(
  '/:jid/sessions/:sessionId/computer-task-requests/:requestId/session',
  authMiddleware,
  async (c) => {
    c.header('Cache-Control', 'private, no-store');
    const user = c.get('user'),
      jid = c.req.param('jid'),
      parentSessionId = c.req.param('sessionId');
    const workspace = getRegisteredGroup(jid);
    if (!workspace || !canAccessGroup(user, { ...workspace, jid }))
      return c.json({ error: 'ComputerTask not found' }, 404);
    const parsed = z
      .strictObject({
        userIntent: z.literal('create_task_session'),
        deviceConsentId: z.string().min(1).max(256),
        digest: z.string().regex(/^[a-f0-9]{64}$/),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!parsed.success)
      return c.json({ error: 'Invalid ComputerTask Session request' }, 400);
    try {
      const result = provisionComputerTaskSession({
        ownerId: user.id,
        parentSessionId,
        requestId: c.req.param('requestId'),
        digest: parsed.data.digest,
        resolve: (request, model) =>
          imageConsentScope(
            jid,
            parentSessionId,
            user.id,
            parsed.data.deviceConsentId,
            request,
            model,
          ),
        create: (frozen) => {
          const sessionId = randomUUID(),
            workspaceJid = `web:computer-task-${sessionId}`,
            folder = `computer-task-${sessionId}`;
          if (
            getRegisteredGroup(workspaceJid) ||
            !getAgentProfileForUser(frozen.profile_id, user.id)
          )
            throw new Error('ComputerTask workspace unavailable');
          // The directory is created only at real resource admission, after
          // its native lease and authority have been checked.
          const directory = path.join(
            STORE_DIR,
            'computer-task-workspaces',
            sessionId,
          );
          const now = new Date().toISOString();
          setRegisteredGroup(workspaceJid, {
            name: 'ComputerTask workspace',
            folder,
            added_at: now,
            executionMode: 'host',
            customCwd: directory,
            created_by: user.id,
            conversation_source: 'manual',
          });
          assignWorkspaceAgentProfile(folder, frozen.profile_id);
          const selected = productModelConfiguration(
            workspaceJid,
            frozen.provider_id,
            { readOnly: true },
          );
          const identity = createHash('sha256')
            .update(
              JSON.stringify({
                id: selected.id,
                api: selected.api,
                baseUrl: selected.baseUrl,
                modelId: selected.modelId,
                maxOutputTokens: selected.maxOutputTokens,
                visionInput: selected.visionInput,
              }),
            )
            .digest('hex');
          if (
            selected.id !== frozen.provider_id ||
            selected.modelId !== frozen.model_id ||
            identity !== frozen.configuration_digest ||
            computerConnectionRevision(selected.id) !==
              frozen.connection_revision
          )
            throw new Error('ComputerTask model changed');
          createAgent(
            {
              id: sessionId,
              group_folder: folder,
              chat_jid: workspaceJid,
              name: 'ComputerTask',
              prompt: '',
              status: 'idle',
              kind: 'conversation',
              created_by: user.id,
              created_at: now,
              completed_at: null,
              result_summary: null,
              last_im_jid: null,
              spawned_from_jid: null,
              source_kind: 'manual',
            },
            {
              kind: 'pi-durable',
              providerId: selected.id,
              configFingerprint: selected.fingerprint,
            },
          );
          blockProductRuntime(sessionId);
          return {
            sessionId,
            workspaceJid,
            modelFingerprint: selected.fingerprint,
          };
        },
      });
      return c.json(result);
    } catch {
      return c.json({ error: 'ComputerTask Session unavailable' }, 409);
    }
  },
);

// The owner explicitly requests native start. The normal Product input path
// wakes Pi; the native tool proves this exact input before holding a lease.
router.post(
  '/:jid/sessions/:sessionId/computer-task-requests/:requestId/start',
  authMiddleware,
  async (c) => {
    c.header('Cache-Control', 'private, no-store');
    const user = c.get('user'),
      jid = c.req.param('jid'),
      parentSessionId = c.req.param('sessionId');
    const workspace = getRegisteredGroup(jid);
    if (!workspace || !canAccessGroup(user, { ...workspace, jid }))
      return c.json({ error: 'ComputerTask not found' }, 404);
    const parsed = z
      .strictObject({
        userIntent: z.literal('start'),
        deviceConsentId: z.string().min(1).max(256),
        digest: z.string().regex(/^[a-f0-9]{64}$/),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!parsed.success)
      return c.json({ error: 'Invalid ComputerTask start request' }, 400);
    try {
      const start = reserveComputerTaskStart({
        ownerId: user.id,
        parentSessionId,
        requestId: c.req.param('requestId'),
        deviceConsentId: parsed.data.deviceConsentId,
        digest: parsed.data.digest,
        resolve: (request, model) =>
          imageConsentScope(
            jid,
            parentSessionId,
            user.id,
            parsed.data.deviceConsentId,
            request,
            model,
          ),
      });
      const service = (
        await import('../personal-agent/product-runtime.js')
      ).getProductRuntimeService();
      await service.submit(
        parentSessionId,
        start.native_input_request_id,
        {
          content: `The owner requested starting ComputerTask ${start.request_id}. Call computer_task_start with this requestId.`,
          sender: user.id,
          senderName: user.username,
          followUpBehavior: 'queue',
        },
        undefined,
        () => assertComputerTaskStartAdmission(start),
      );
      return c.json({
        requestId: start.request_id,
        state: 'start_submitted',
        execution: 'not_started',
      });
    } catch {
      return c.json({ error: 'ComputerTask start unavailable' }, 409);
    }
  },
);

const TakeoverBodySchema = z.strictObject({
  userIntent: z.literal('takeover'),
  reason: z
    .enum(['manual_takeover', 'login', 'captcha', 'mfa', 'other'])
    .optional(),
  acquireControl: z.boolean().optional(),
  ttlSeconds: z.number().int().min(1).max(300).optional(),
});

const ResumeBodySchema = z.strictObject({
  userIntent: z.literal('resume'),
});

router.post(
  '/:jid/sessions/:sessionId/computer-task-requests/:requestId/takeover',
  authMiddleware,
  async (c) => {
    c.header('Cache-Control', 'private, no-store');
    const user = c.get('user');
    const jid = c.req.param('jid');
    const session = c.req.param('sessionId');
    const requestId = c.req.param('requestId');
    const workspace = getRegisteredGroup(jid);
    if (!workspace || !canAccessGroup(user, { ...workspace, jid }))
      return c.json({ error: 'ComputerTask not found' }, 404);
    const parsed = TakeoverBodySchema.safeParse(
      await c.req.json().catch(() => null),
    );
    if (!parsed.success)
      return c.json({ error: 'Invalid takeover request' }, 400);
    try {
      const root = authorizePrivateIntentStop(session, user.id);
      if (root.workspace_jid !== jid || getCollaborationChild(session))
        return c.json({ error: 'ComputerTask not found' }, 404);
      const execution = readComputerTaskExecution(user.id, session, requestId);
      if (!execution)
        return c.json({ error: 'ComputerTask execution not found' }, 404);
      if (
        execution.outcome !== 'running' &&
        execution.outcome !== 'awaiting_human_takeover'
      ) {
        return c.json(
          {
            error: 'ComputerTask execution is terminal',
            outcome: execution.outcome,
          },
          409,
        );
      }
      const lease = readComputerTaskNativeLease(user.id, session, requestId);
      if (!lease || lease.state !== 'active') {
        return c.json({ error: 'ComputerTask lease unavailable' }, 409);
      }
      const reason = parsed.data.reason ?? 'manual_takeover';
      const computer = readLocalComputer(session, user.id) ?? null;
      let controlLease: ScreenControlLeaseGrant | null = null;
      if (
        parsed.data.acquireControl !== false &&
        computer &&
        computer.resource.state === 'online'
      ) {
        const currentSummary = readScreenLeaseSummary({
          resourceId: computer.resource.id,
          ownerId: user.id,
          sessionId: session,
          available: true,
        });
        if (!currentSummary.control.heldBySession) {
          controlLease = acquireScreenControlLease({
            resourceId: computer.resource.id,
            ownerId: user.id,
            sessionId: session,
            dotId: computer.binding.dotId,
            holderKind: 'human',
            takeoverReason: reason,
            ttlSeconds: parsed.data.ttlSeconds,
          });
        }
      }
      const paused = pauseComputerTaskForTakeover({
        requestId,
        ownerId: user.id,
        parentSessionId: session,
        reason,
      });
      const cancelledIds = cancelComputerTaskMcpApprovals(
        session,
        user.id,
        lease.native_conversation_id,
        'computer-task-takeover',
      );
      for (const id of cancelledIds)
        cancelDeviceCommand(id, 'computer-task-takeover');
      touchProductRuntimeRevision(session);
      try {
        (await import('../personal-agent/product-runtime.js'))
          .getProductRuntimeService()
          .publishSessionUpdate(session);
      } catch {
        /* Runtime service may not be started in isolated route tests. */
      }
      const screenLease = computer
        ? readScreenLeaseSummary({
            resourceId: computer.resource.id,
            ownerId: user.id,
            sessionId: session,
            available: computer.resource.state === 'online',
          })
        : null;
      return c.json({
        requestId,
        outcome: paused.execution.outcome,
        takeoverEpoch: paused.execution.takeover_epoch,
        needsReobservation: paused.execution.needs_reobservation === 1,
        takeoverReason: paused.execution.takeover_reason,
        controlLease,
        screenLease,
      });
    } catch (error) {
      if (error instanceof ScreenLeaseError) {
        return c.json({ error: error.message, code: error.code }, error.status);
      }
      return c.json({ error: 'ComputerTask takeover unavailable' }, 409);
    }
  },
);

router.post(
  '/:jid/sessions/:sessionId/computer-task-requests/:requestId/resume',
  authMiddleware,
  async (c) => {
    c.header('Cache-Control', 'private, no-store');
    const user = c.get('user');
    const jid = c.req.param('jid');
    const session = c.req.param('sessionId');
    const requestId = c.req.param('requestId');
    const workspace = getRegisteredGroup(jid);
    if (!workspace || !canAccessGroup(user, { ...workspace, jid }))
      return c.json({ error: 'ComputerTask not found' }, 404);
    const parsed = ResumeBodySchema.safeParse(
      await c.req.json().catch(() => null),
    );
    if (!parsed.success)
      return c.json({ error: 'Invalid resume request' }, 400);
    try {
      const root = authorizePrivateIntentStop(session, user.id);
      if (
        root.state !== 'ready' ||
        root.workspace_jid !== jid ||
        getCollaborationChild(session)
      )
        return c.json({ error: 'ComputerTask not found' }, 404);
      const execution = readComputerTaskExecution(user.id, session, requestId);
      if (!execution)
        return c.json({ error: 'ComputerTask execution not found' }, 404);
      if (execution.outcome !== 'awaiting_human_takeover') {
        return c.json(
          {
            error: 'ComputerTask is not awaiting human takeover',
            outcome: execution.outcome,
          },
          409,
        );
      }
      const start = readComputerTaskStart(user.id, session, requestId);
      const lease = readComputerTaskNativeLease(user.id, session, requestId);
      if (
        !start ||
        !lease ||
        lease.state !== 'active' ||
        !hasActiveComputerTaskWaiter(requestId)
      ) {
        return c.json({ error: 'ComputerTask lease unavailable' }, 409);
      }

      let authority: ReturnType<typeof assertComputerTaskExecutionAuthority>;
      try {
        authority = assertComputerTaskExecutionAuthority({
          workspaceJid: jid,
          parentSessionId: session,
          ownerId: user.id,
          requestId,
          deviceConsentId: start.device_consent_id,
          consentDigest: start.consent_digest,
          requireActiveLease: true,
          allowPaused: true,
        });
      } catch (error) {
        if (error instanceof ComputerTaskDeviceDisconnectedError) {
          return c.json(
            {
              error: error.message,
              code: 'device_disconnected',
              outcome: 'awaiting_human_takeover',
            },
            409,
          );
        }
        if (error instanceof ComputerTaskNeedsConfigurationError) {
          fenceComputerTaskExecution(
            requestId,
            user.id,
            'needs_configuration',
            'needs_configuration',
          );
          settleComputerTaskNativeLease(user.id, session, requestId, 'stopped');
          return c.json(
            {
              error: error.message,
              code: 'needs_configuration',
              outcome: 'needs_configuration',
            },
            409,
          );
        }
        const message =
          error instanceof Error ? error.message : String(error ?? '');
        const fencedOutcome = message.includes('revoked')
          ? ('revoked' as const)
          : message.includes('expired')
            ? ('expired' as const)
            : ('failed' as const);
        const fencedCode =
          fencedOutcome === 'revoked'
            ? 'image_consent_revoked'
            : fencedOutcome === 'expired'
              ? 'deadline_expired'
              : 'authority_unavailable';
        fenceComputerTaskExecution(
          requestId,
          user.id,
          fencedOutcome,
          fencedCode,
        );
        settleComputerTaskNativeLease(
          user.id,
          session,
          requestId,
          fencedOutcome === 'expired' ? 'expired' : 'stopped',
        );
        return c.json(
          {
            error: 'ComputerTask authority unavailable',
            code: fencedCode,
            outcome: fencedOutcome,
          },
          409,
        );
      }

      const controlRevoke = revokeHumanScreenControlOnResume({
        resourceId: authority.decision.computerId,
        ownerId: user.id,
        reason: 'computer_task_resumed',
      });
      const resumed = resumeComputerTaskFromTakeover({
        requestId,
        ownerId: user.id,
        parentSessionId: session,
      });
      touchProductRuntimeRevision(session);
      try {
        (await import('../personal-agent/product-runtime.js'))
          .getProductRuntimeService()
          .publishSessionUpdate(session);
      } catch {
        /* Runtime service may not be started in isolated route tests. */
      }
      const computer = readLocalComputer(session, user.id) ?? null;
      return c.json({
        requestId,
        outcome: resumed.outcome,
        takeoverEpoch: resumed.takeover_epoch,
        needsReobservation: resumed.needs_reobservation === 1,
        fencingEpoch: controlRevoke.fencingEpoch,
        screenLease: computer?.screenLease ?? null,
      });
    } catch {
      return c.json({ error: 'ComputerTask resume unavailable' }, 409);
    }
  },
);

router.get(
  '/:jid/sessions/:sessionId/computer-task-requests/:requestId/execution',
  authMiddleware,
  (c) => {
    c.header('Cache-Control', 'private, no-store');
    const user = c.get('user'),
      jid = c.req.param('jid'),
      session = c.req.param('sessionId'),
      requestId = c.req.param('requestId');
    const workspace = getRegisteredGroup(jid);
    if (!workspace || !canAccessGroup(user, { ...workspace, jid }))
      return c.json({ error: 'ComputerTask not found' }, 404);
    try {
      const root = authorizePrivateIntentStop(session, user.id);
      if (root.workspace_jid !== jid || getCollaborationChild(session))
        throw new Error('Session unavailable');
      const execution = readComputerTaskExecution(user.id, session, requestId);
      if (!execution)
        return c.json({ error: 'ComputerTask execution not found' }, 404);
      return c.json({
        execution: {
          requestId: execution.request_id,
          taskSessionId: execution.task_session_id,
          outcome: execution.outcome,
          errorCode: execution.error_code,
          takeoverEpoch: execution.takeover_epoch,
          takeoverReason: execution.takeover_reason,
          needsReobservation: execution.needs_reobservation === 1,
          pausedAt: execution.paused_at,
          resumedAt: execution.resumed_at,
          modelRequestsUsed: execution.model_requests_used,
          toolCallsUsed: execution.tool_calls_used,
          maxModelRequests: execution.max_model_requests,
          maxToolCalls: execution.max_tool_calls,
          observeCount: execution.observe_count,
          actionsDispatched: execution.action_dispatched,
          actionsDenied: execution.action_denied,
          verifiedAfterAction: execution.verified_after_action === 1,
          lastObserveCallId: execution.last_observe_call_id,
          lastActionCallId: execution.last_action_call_id,
          observationSummary: execution.observation_summary,
          summary: execution.summary_json
            ? (JSON.parse(execution.summary_json) as Record<string, unknown>)
            : null,
          createdAt: execution.created_at,
          updatedAt: execution.updated_at,
        },
      });
    } catch {
      return c.json({ error: 'ComputerTask not found' }, 404);
    }
  },
);

/** This endpoint only fences the persisted pending intent. It must not be used
 * to represent native or device Stop when ComputerTask execution is added. */
router.post(
  '/:jid/sessions/:sessionId/computer-tasks/:taskId/stop',
  authMiddleware,
  async (c) => {
    c.header('Cache-Control', 'private, no-store');
    const user = c.get('user');
    const jid = c.req.param('jid');
    const sessionId = c.req.param('sessionId');
    const workspace = getRegisteredGroup(jid);
    if (!workspace || !canAccessGroup(user, { ...workspace, jid }))
      return c.json({ error: 'ComputerTask not found' }, 404);
    if (!body.safeParse(await c.req.json().catch(() => null)).success)
      return c.json({ error: 'Invalid stop request' }, 400);
    try {
      const root = authorizePrivateIntentStop(sessionId, user.id);
      if (root.workspace_jid !== jid || getCollaborationChild(sessionId))
        throw new Error('ComputerTask not found');
      const result = stopOwnedComputerTaskIntent(
        user.id,
        sessionId,
        c.req.param('taskId'),
      );
      return c.json({
        taskId: result.task_id,
        state: result.state,
        revision: result.revision,
        scope: 'pending_intent',
      });
    } catch {
      return c.json({ error: 'ComputerTask not found' }, 404);
    }
  },
);
export default router;
