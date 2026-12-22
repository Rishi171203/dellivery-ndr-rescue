import type { FastifyInstance } from "fastify";
import {
  CreateEvaluationConversationRequestSchema,
  CreateEvaluationConversationResponseSchema,
  EvaluationMessagesResponseSchema,
  SendEvaluationMessageRequestSchema
} from "@dellivery/shared";
import type { ConversationService } from "../../application/conversation-service.js";
import {
  isConflict,
  isShipmentNotFound,
  isTmsLookupFailure,
  isTmsUnavailable
} from "../../application/conversation-service.js";
import { TmsCredentialMismatchError } from "../../integrations/tms/client.js";
import { ConversationNotFoundError } from "../../persistence/repository.js";

interface EvaluationRouteOptions {
  conversations: ConversationService;
}

export async function registerEvaluationRoutes(
  app: FastifyInstance,
  options: EvaluationRouteOptions
): Promise<void> {
  app.post("/api/eval/conversations", async (request, reply) => {
    const parsed = CreateEvaluationConversationRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Invalid request" });
    }

    try {
      const response = await options.conversations.create(
        parsed.data.awb,
        parsed.data.tms_api_key
      );
      const validated = CreateEvaluationConversationResponseSchema.safeParse(response);
      if (!validated.success) {
        request.log.error({ event: "evaluation_create_response_contract_failed" });
        return reply.code(500).send({ error: "Unable to create conversation" });
      }
      return reply.send(validated.data);
    } catch (error) {
      if (error instanceof TmsCredentialMismatchError) {
        return reply.code(401).send({ error: "TMS credential rejected" });
      }
      if (isTmsUnavailable(error)) {
        return reply.code(503).send({ error: "TMS integration is not configured" });
      }
      if (isShipmentNotFound(error)) {
        return reply.code(404).send({ error: "Shipment not found" });
      }
      if (isTmsLookupFailure(error)) {
        return reply.code(502).send({ error: "Unable to retrieve shipment context" });
      }
      request.log.error({ event: "evaluation_conversation_creation_failed" });
      return reply.code(500).send({ error: "Unable to create conversation" });
    }
  });

  app.post<{ Params: { id: string } }>(
    "/api/eval/conversations/:id/messages",
    async (request, reply) => {
      const id = request.params.id;
      const parsed = SendEvaluationMessageRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: "Invalid request" });
      }
      const sourceMessageId = request.headers["idempotency-key"];
      if (
        sourceMessageId !== undefined &&
        (typeof sourceMessageId !== "string" ||
          sourceMessageId.trim().length === 0 ||
          sourceMessageId.length > 200)
      ) {
        return reply.code(400).send({ error: "Invalid idempotency key" });
      }
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
        return reply.code(400).send({ error: "Invalid conversation id" });
      }

      try {
        const response = await options.conversations.sendMessage(
          id,
          parsed.data.text,
          typeof sourceMessageId === "string" ? sourceMessageId : undefined
        );
        const validated = EvaluationMessagesResponseSchema.safeParse(response);
        if (!validated.success) {
          request.log.error({ event: "evaluation_message_response_contract_failed" });
          return reply.code(500).send({ error: "Unable to process message" });
        }
        return reply.send(validated.data);
      } catch (error) {
        if (error instanceof ConversationNotFoundError) {
          return reply.code(404).send({ error: "Conversation not found" });
        }
        if (isConflict(error)) {
          return reply.code(409).send({ error: "Conversation changed; retry with current state" });
        }
        request.log.error({ event: "evaluation_message_processing_failed" });
        return reply.code(500).send({ error: "Unable to process message" });
      }
    }
  );
}
