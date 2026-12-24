import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  CreateEvaluationConversationResponseSchema,
  BrandConfigurationListResponseSchema,
  BrandConfigurationSchema,
  BrandConfigurationRequestSchema,
  CustomerChatMessageRequestSchema,
  CustomerChatMessageResponseSchema,
  CustomerChatStartRequestSchema,
  CustomerChatStartResponseSchema,
  OpsConversationListResponseSchema,
  OpsConversationResponseSchema,
  OpsMetricsResponseSchema,
  OpsShipmentListResponseSchema,
  OpsShipmentQuerySchema,
  OutreachJobListResponseSchema,
  OpsTimelineResponseSchema,
  OperatorMessageRequestSchema,
  OperatorRequestSchema,
  OutcomeReviewRequestSchema
} from "@dellivery/shared";
import type { IdempotentActionService } from "../../application/action-service.js";
import {
  ConversationOwnershipConflictError,
  ConversationService,
  isShipmentNotFound,
  isTmsLookupFailure,
  isTmsUnavailable
} from "../../application/conversation-service.js";
import { ConversationNotFoundError } from "../../persistence/repository.js";
import { OpsService, ShipmentNotOpenError } from "../../application/ops-service.js";
import {
  BrandConfigurationService,
  normalizeBrand
} from "../../application/brand-config-service.js";
import { TmsRequestError } from "../../integrations/tms/request-policy.js";

interface OperationsRouteOptions {
  operations: OpsService;
  conversations: ConversationService;
  demoShipments?: Array<{ awb: string; reason: string }>;
  demoConversationIds?: Set<string>;
  demoConversations?: ConversationService;
  actions: IdempotentActionService;
  brandConfigurations: BrandConfigurationService;
  tmsMode: "simulator" | "real" | "unconfigured";
  operatorId: string;
  opsApiToken?: string;
}

function isAuthorized(request: FastifyRequest, token?: string): boolean {
  if (!token) return process.env.NODE_ENV !== "production";
  const header = request.headers.authorization;
  if (!header?.startsWith("Bearer ")) return false;
  const presented = Buffer.from(header.slice(7));
  const expected = Buffer.from(token);
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}

function validateUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    value
  );
}

function isNotFound(error: unknown): boolean {
  return error instanceof ConversationNotFoundError;
}

function isOwnershipConflict(error: unknown): boolean {
  return error instanceof ConversationOwnershipConflictError;
}

export async function registerOperationsRoutes(
  app: FastifyInstance,
  options: OperationsRouteOptions
): Promise<void> {
  const requireOperator = async (
    request: FastifyRequest,
    reply: FastifyReply
  ) => {
    if (!isAuthorized(request, options.opsApiToken)) {
      return reply.code(401).send({ error: "Operator authentication required" });
    }
  };

  app.get<{ Querystring: { limit?: string } }>(
    "/api/ops/conversations",
    { preHandler: requireOperator },
    async (request, reply) => {
      const limit = Number(request.query.limit ?? 100);
      if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
        return reply.code(400).send({ error: "Invalid conversation limit" });
      }
      try {
        const parsed = OpsConversationListResponseSchema.safeParse({
          conversations: await options.operations.listConversations(limit)
        });
        if (!parsed.success) {
          request.log.error({ event: "ops_conversations_response_contract_failed" });
          return reply.code(500).send({ error: "Unable to list conversations" });
        }
        return parsed.data;
      } catch {
        request.log.error({ event: "ops_conversations_load_failed" });
        return reply.code(500).send({ error: "Unable to list conversations" });
      }
    }
  );

  app.get<{ Querystring: Record<string, string | undefined> }>(
    "/api/ops/shipments",
    { preHandler: requireOperator },
    async (request, reply) => {
      const filters = OpsShipmentQuerySchema.safeParse(request.query);
      if (!filters.success) return reply.code(400).send({ error: "Invalid filters" });
      const { search, status, reason, language, page, page_size: pageSize } =
        filters.data;
      const result = await options.operations.listShipments({
        ...(search ? { search } : {}),
        ...(status ? { status } : {}),
        ...(reason ? { reason } : {}),
        ...(language ? { language } : {}),
        page,
        pageSize
      });
      const parsed = OpsShipmentListResponseSchema.safeParse(result);
      if (!parsed.success) {
        request.log.error({ event: "ops_shipment_response_contract_failed" });
        return reply.code(500).send({ error: "Unable to list shipments" });
      }
      return parsed.data;
    }
  );

  app.get("/api/ops/metrics", { preHandler: requireOperator }, async (request, reply) => {
    const parsed = OpsMetricsResponseSchema.safeParse({
      metrics: await options.operations.metrics()
    });
    if (!parsed.success) {
      request.log.error({ event: "ops_metrics_response_contract_failed" });
      return reply.code(500).send({ error: "Unable to load metrics" });
    }
    return parsed.data;
  });

  app.get<{ Querystring: { limit?: string } }>(
    "/api/ops/outreach/jobs",
    { preHandler: requireOperator },
    async (request, reply) => {
      const requestedLimit = Number(request.query.limit ?? 100);
      if (!Number.isInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > 500) {
        return reply.code(400).send({ error: "Invalid job limit" });
      }
      const parsed = OutreachJobListResponseSchema.safeParse({
        jobs: await options.operations.outreachJobs(requestedLimit)
      });
      if (!parsed.success) {
        request.log.error({ event: "outreach_jobs_response_contract_failed" });
        return reply.code(500).send({ error: "Unable to load outreach jobs" });
      }
      return parsed.data;
    }
  );

  app.post<{ Params: { id: string } }>(
    "/api/ops/outreach/jobs/:id/cancel",
    { preHandler: requireOperator },
    async (request, reply) => {
      if (!validateUuid(request.params.id)) {
        return reply.code(400).send({ error: "Invalid outreach job id" });
      }
      const parsedBody = OperatorRequestSchema.safeParse(request.body);
      if (!parsedBody.success) return reply.code(400).send({ error: "Invalid request" });
      const cancelled = await options.operations.cancelOutreachJob(
        request.params.id,
        new Date().toISOString()
      );
      if (!cancelled) {
        return reply.code(409).send({ error: "Only pending outreach jobs can be cancelled" });
      }
      return { status: "cancelled" };
    }
  );

  app.post<{ Params: { id: string } }>(
    "/api/ops/outreach/jobs/:id/retry",
    { preHandler: requireOperator },
    async (request, reply) => {
      if (!validateUuid(request.params.id)) {
        return reply.code(400).send({ error: "Invalid outreach job id" });
      }
      const parsedBody = OperatorRequestSchema.safeParse(request.body);
      if (!parsedBody.success) return reply.code(400).send({ error: "Invalid request" });
      const retried = await options.operations.retryOutreachJob(
        request.params.id,
        new Date().toISOString()
      );
      if (!retried) {
        return reply.code(409).send({
          error: "Only retry-exhausted outreach jobs can be retried"
        });
      }
      return { status: "pending" };
    }
  );

  app.get("/api/ops/brands", { preHandler: requireOperator }, async (_request, reply) => {
    try {
      const parsed = BrandConfigurationListResponseSchema.safeParse({
        configurations: await options.brandConfigurations.list()
      });
      if (!parsed.success) {
        return reply.code(500).send({ error: "Unable to load brand configurations" });
      }
      return parsed.data;
    } catch {
      return reply.code(500).send({ error: "Unable to load brand configurations" });
    }
  });

  app.get<{ Params: { brand: string } }>(
    "/api/ops/brands/:brand/config",
    { preHandler: requireOperator },
    async (request, reply) => {
      const brand = request.params.brand.trim();
      if (!brand || brand.length > 100 || /[\u0000-\u001f]/u.test(brand)) {
        return reply.code(400).send({ error: "Invalid brand name" });
      }
      try {
        const configuration = await options.brandConfigurations.getOrCreate(
          brand
        );
        const parsed = BrandConfigurationSchema.safeParse(configuration);
        if (!parsed.success) {
          return reply.code(500).send({ error: "Stored brand configuration is invalid" });
        }
        return { configuration: parsed.data };
      } catch {
        request.log.error({ event: "brand_configuration_load_failed" });
        return reply.code(500).send({ error: "Unable to load brand configuration" });
      }
    }
  );

  app.put<{ Params: { brand: string } }>(
    "/api/ops/brands/:brand/config",
    { preHandler: requireOperator },
    async (request, reply) => {
      const parsedBody = BrandConfigurationRequestSchema.safeParse(request.body);
      if (!parsedBody.success) {
        return reply.code(400).send({ error: "Invalid brand configuration" });
      }
      if (normalizeBrand(parsedBody.data.brand) !== normalizeBrand(request.params.brand)) {
        return reply.code(400).send({ error: "Brand path does not match configuration" });
      }
      try {
        const configuration = await options.brandConfigurations.save(
          parsedBody.data,
          request.params.brand
        );
        return { configuration };
      } catch {
        request.log.error({ event: "brand_configuration_save_failed" });
        return reply.code(500).send({ error: "Unable to save brand configuration" });
      }
    }
  );

  app.post<{ Params: { awb: string } }>(
    "/api/ops/shipments/:awb/conversation",
    { preHandler: requireOperator },
    async (request, reply) => {
      const awb = request.params.awb;
      if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(awb)) {
        return reply.code(400).send({ error: "Invalid AWB" });
      }
      try {
        const result = await options.operations.startConversation(awb);
        const parsed = CreateEvaluationConversationResponseSchema.safeParse(result);
        if (!parsed.success) return reply.code(500).send({ error: "Unable to start conversation" });
        return parsed.data;
      } catch (error) {
        if (isShipmentNotFound(error)) return reply.code(404).send({ error: "Shipment not found" });
        if (error instanceof ShipmentNotOpenError) return reply.code(409).send({ error: "Only open NDR shipments can start a conversation" });
        if (isTmsUnavailable(error)) return reply.code(503).send({ error: "TMS context is unavailable" });
        if (isTmsLookupFailure(error)) return reply.code(502).send({ error: "Unable to retrieve shipment context" });
        return reply.code(500).send({ error: "Unable to start conversation" });
      }
    }
  );

  app.get<{ Params: { awb: string } }>(
    "/api/ops/shipments/:awb",
    { preHandler: requireOperator },
    async (request, reply) => {
      const shipment = await options.operations.shipment(request.params.awb);
      if (!shipment) return reply.code(404).send({ error: "Shipment not found" });
      return { shipment };
    }
  );

  app.get<{ Params: { awb: string } }>(
    "/api/ops/shipments/:awb/timeline",
    { preHandler: requireOperator },
    async (request, reply) => {
      const parsed = OpsTimelineResponseSchema.safeParse({
        events: await options.operations.timeline(request.params.awb)
      });
      if (!parsed.success) {
        request.log.error({ event: "ops_timeline_response_contract_failed" });
        return reply.code(500).send({ error: "Unable to load timeline" });
      }
      return parsed.data;
    }
  );

  app.get<{ Params: { id: string } }>(
    "/api/ops/conversations/:id",
    { preHandler: requireOperator },
    async (request, reply) => {
      if (!validateUuid(request.params.id)) {
        return reply.code(400).send({ error: "Invalid conversation id" });
      }
      const conversation = await options.operations.conversation(request.params.id);
      if (!conversation) return reply.code(404).send({ error: "Conversation not found" });
      const parsed = OpsConversationResponseSchema.safeParse({ conversation });
      if (!parsed.success) {
        request.log.error({ event: "ops_conversation_response_contract_failed" });
        return reply.code(500).send({ error: "Unable to load conversation" });
      }
      return parsed.data;
    }
  );

  app.post<{ Params: { id: string } }>(
    "/api/ops/conversations/:id/takeover",
    { preHandler: requireOperator },
    async (request, reply) => {
      if (!validateUuid(request.params.id)) {
        return reply.code(400).send({ error: "Invalid conversation id" });
      }
      const parsedBody = OperatorRequestSchema.safeParse(request.body);
      if (!parsedBody.success) return reply.code(400).send({ error: "Invalid request" });
      try {
        const takeover = await (options.demoConversations && await isDemoConversation(request.params.id) ? options.demoConversations : options.conversations).takeOverConversation(
          request.params.id,
          options.operatorId
        );
        return { takeover };
      } catch (error) {
        if (isNotFound(error)) return reply.code(404).send({ error: "Conversation not found" });
        if (isOwnershipConflict(error)) return reply.code(409).send({ error: "Conversation is owned by another operator" });
        return reply.code(409).send({ error: "Conversation cannot be taken over" });
      }
    }
  );

  app.post<{ Params: { id: string } }>(
    "/api/ops/conversations/:id/resume",
    { preHandler: requireOperator },
    async (request, reply) => {
      if (!validateUuid(request.params.id)) {
        return reply.code(400).send({ error: "Invalid conversation id" });
      }
      const parsedBody = OperatorRequestSchema.safeParse(request.body);
      if (!parsedBody.success) return reply.code(400).send({ error: "Invalid request" });
      try {
        const conversation = await (options.demoConversations && await isDemoConversation(request.params.id) ? options.demoConversations : options.conversations).resumeConversation(
          request.params.id,
          options.operatorId
        );
        return { conversation: await options.operations.conversation(conversation.id) };
      } catch (error) {
        if (isNotFound(error)) return reply.code(404).send({ error: "Conversation not found" });
        if (isOwnershipConflict(error)) return reply.code(403).send({ error: "Conversation is owned by another operator" });
        return reply.code(409).send({ error: "Conversation cannot be resumed" });
      }
    }
  );

  app.post<{ Params: { id: string } }>(
    "/api/ops/conversations/:id/close",
    { preHandler: requireOperator },
    async (request, reply) => {
      if (!validateUuid(request.params.id)) {
        return reply.code(400).send({ error: "Invalid conversation id" });
      }
      const parsedBody = OperatorRequestSchema.safeParse(request.body);
      if (!parsedBody.success) return reply.code(400).send({ error: "Invalid request" });
      try {
        const conversation = await (options.demoConversations && await isDemoConversation(request.params.id) ? options.demoConversations : options.conversations).closeConversation(
          request.params.id,
          options.operatorId
        );
        return { conversation: await options.operations.conversation(conversation.id) };
      } catch (error) {
        if (isNotFound(error)) return reply.code(404).send({ error: "Conversation not found" });
        if (isOwnershipConflict(error)) return reply.code(403).send({ error: "Conversation is owned by another operator" });
        return reply.code(409).send({ error: "Conversation cannot be closed" });
      }
    }
  );

  app.post<{ Params: { id: string } }>(
    "/api/ops/conversations/:id/reminder",
    { preHandler: requireOperator },
    async (request, reply) => {
      if (!validateUuid(request.params.id)) {
        return reply.code(400).send({ error: "Invalid conversation id" });
      }
      const parsedBody = OperatorRequestSchema.safeParse(request.body);
      if (!parsedBody.success) return reply.code(400).send({ error: "Invalid request" });
      try {
        const response = await (options.demoConversations && await isDemoConversation(request.params.id) ? options.demoConversations : options.conversations).sendReminder(
          request.params.id,
          options.operatorId
        );
        return response;
      } catch (error) {
        if (isNotFound(error)) return reply.code(404).send({ error: "Conversation not found" });
        if (isOwnershipConflict(error)) return reply.code(403).send({ error: "Conversation is owned by another operator" });
        return reply.code(409).send({ error: "Reminder cannot be sent" });
      }
    }
  );

  app.post<{ Params: { id: string } }>(
    "/api/ops/conversations/:id/messages",
    { preHandler: requireOperator },
    async (request, reply) => {
      if (!validateUuid(request.params.id)) {
        return reply.code(400).send({ error: "Invalid conversation id" });
      }
      const parsedBody = OperatorMessageRequestSchema.safeParse(request.body);
      if (!parsedBody.success) return reply.code(400).send({ error: "Invalid request" });
      try {
        const conversation = await (options.demoConversations && await isDemoConversation(request.params.id) ? options.demoConversations : options.conversations).sendOperatorMessage(
          request.params.id,
          options.operatorId,
          parsedBody.data.text
        );
        return { conversation: await options.operations.conversation(conversation.id) };
      } catch (error) {
        if (isNotFound(error)) return reply.code(404).send({ error: "Conversation not found" });
        if (isOwnershipConflict(error)) return reply.code(403).send({ error: "Conversation is owned by another operator" });
        return reply.code(409).send({ error: "Operator message cannot be sent" });
      }
    }
  );

  app.post<{ Params: { id: string } }>(
    "/api/ops/conversations/:id/review",
    { preHandler: requireOperator },
    async (request, reply) => {
      if (!validateUuid(request.params.id)) {
        return reply.code(400).send({ error: "Invalid conversation id" });
      }
      const parsedBody = OutcomeReviewRequestSchema.safeParse(request.body);
      if (!parsedBody.success) return reply.code(400).send({ error: "Invalid request" });
      try {
        const service = options.demoConversations && await isDemoConversation(request.params.id)
          ? options.demoConversations : options.conversations;
        const conversation = await service.reviewOutcome(
          request.params.id,
          options.operatorId,
          parsedBody.data.decision
        );
        return { conversation: await options.operations.conversation(conversation.id) };
      } catch (error) {
        if (isNotFound(error)) return reply.code(404).send({ error: "Conversation not found" });
        if (isOwnershipConflict(error)) return reply.code(403).send({ error: "Conversation is owned by another operator" });
        return reply.code(409).send({ error: "Outcome cannot be reviewed" });
      }
    }
  );

  app.post<{ Params: { key: string } }>(
    "/api/ops/actions/:key/reconcile",
    { preHandler: requireOperator },
    async (request, reply) => {
      if (!/^[0-9a-f]{64}$/i.test(request.params.key)) {
        return reply.code(400).send({ error: "Invalid action key" });
      }
      try {
        return await options.actions.reconcile(request.params.key);
      } catch {
        return reply.code(502).send({ error: "Action reconciliation failed" });
      }
    }
  );

  const demoConversations = options.demoConversations ?? (options.tmsMode === "simulator" ? options.conversations : undefined);

  app.get("/api/customer/demo-shipments", async (_request, reply) => {
    if (!options.demoShipments) return reply.code(503).send({ error: "Demo fixtures unavailable" });
    return { shipments: options.demoShipments };
  });

  const isDemoConversation = async (id: string): Promise<boolean> => {
    if (options.demoConversationIds) return options.demoConversationIds.has(id);
    return options.tmsMode === "simulator";
  };

  app.post("/api/customer/conversations", async (request, reply) => {
    if (!demoConversations) {
      return reply.code(503).send({ error: "Customer demo chat is simulator-only" });
    }
    const parsed = CustomerChatStartRequestSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid request" });
    try {
      const created = await demoConversations.create(parsed.data.awb, "");
      const validated = CustomerChatStartResponseSchema.safeParse(created);
      if (!validated.success) return reply.code(500).send({ error: "Unable to start chat" });
      return validated.data;
    } catch (error) {
      if (isShipmentNotFound(error) || (error instanceof TmsRequestError && error.statusCode === 404)) {
        return reply.code(404).send({ error: "Shipment not found in simulator" });
      }
      return reply.code(502).send({ error: "Unable to start chat" });
    }
  });

  app.get<{ Params: { id: string } }>(
    "/api/customer/conversations/:id",
    async (request, reply) => {
      if (!demoConversations) {
        return reply.code(503).send({ error: "Customer demo chat is simulator-only" });
      }
      if (!validateUuid(request.params.id)) {
        return reply.code(400).send({ error: "Invalid conversation id" });
      }
      if (!(await isDemoConversation(request.params.id))) return reply.code(404).send({ error: "Conversation not found" });
      const conversation = await options.operations.conversation(request.params.id);
      if (!conversation) return reply.code(404).send({ error: "Conversation not found" });
      const parsed = OpsConversationResponseSchema.safeParse({ conversation });
      if (!parsed.success) return reply.code(500).send({ error: "Unable to load conversation" });
      return parsed.data;
    }
  );

  app.post<{ Params: { id: string } }>(
    "/api/customer/conversations/:id/messages",
    async (request, reply) => {
      if (!demoConversations) {
        return reply.code(503).send({ error: "Customer demo chat is simulator-only" });
      }
      if (!validateUuid(request.params.id)) {
        return reply.code(400).send({ error: "Invalid conversation id" });
      }
      const parsed = CustomerChatMessageRequestSchema.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: "Invalid request" });
      try {
        if (!(await isDemoConversation(request.params.id))) return reply.code(404).send({ error: "Conversation not found" });
        const response = await demoConversations.sendMessage(
          request.params.id,
          parsed.data.text,
          parsed.data.message_id
        );
        const validated = CustomerChatMessageResponseSchema.safeParse(response);
        if (!validated.success) return reply.code(500).send({ error: "Unable to process message" });
        return validated.data;
      } catch (error) {
        if (isNotFound(error)) return reply.code(404).send({ error: "Conversation not found" });
        return reply.code(409).send({ error: "Message could not be processed" });
      }
    }
  );
}
