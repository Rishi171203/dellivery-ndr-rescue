import { z } from "zod";
const StructuredOutcomeSchema = z
  .object({
    type: z.enum([
      "reattempt_scheduled",
      "address_corrected",
      "landmark_collected",
      "switch_to_prepaid",
      "rto_confirmed",
      "customer_refused",
      "customer_abusive",
      "customer_unreachable",
      "human_intervention_required",
      "customer_opted_out"
    ]),
    confirmed: z.boolean(),
    slot: z.enum(["morning", "afternoon", "evening"]).optional(),
    scheduledDate: z.string().optional(),
    address: z
      .object({
        line1: z.string().optional(),
        houseNumber: z.string().optional(),
        landmark: z.string().optional(),
        city: z.string().optional(),
        pincode: z.string().optional()
      })
      .optional(),
    reason: z.string().optional()
  })
  .strict();

const ConversationMessageSchema = z
  .object({
    id: z.string().uuid(),
    sourceMessageId: z.string().optional(),
    role: z.enum(["assistant", "customer", "operator", "system"]),
    text: z.string(),
    createdAt: z.string().datetime()
  })
  .strict();

export const OpsShipmentSchema = z
  .object({
    awb: z.string(),
    brand: z.string(),
    reason: z.enum([
      "CUSTOMER_NOT_REACHABLE",
      "ADDRESS_ISSUE",
      "FUTURE_DELIVERY_REQUESTED",
      "CUSTOMER_REFUSED",
      "COD_NOT_READY",
      "UNKNOWN"
    ]),
    attemptedAt: z.string().datetime(),
    attemptNumber: z.number().int().nonnegative(),
    paymentMode: z.enum(["COD", "PREPAID"]),
    codAmount: z.number().nonnegative(),
    status: z.enum([
      "ndr_open",
      "reattempt_scheduled",
      "address_updated",
      "prepaid",
      "rto",
      "opted_out",
      "new",
      "active",
      "awaiting_customer",
      "human_takeover",
      "resolved",
      "closed"
    ]),
    shipmentStatus: z.enum([
      "ndr_open",
      "reattempt_scheduled",
      "address_updated",
      "prepaid",
      "rto",
      "opted_out"
    ]),
    language: z.enum(["en", "hi", "hinglish", "ta", "unknown"]),
    conversationId: z.string().uuid().optional(),
    conversationState: z
      .enum([
        "new",
        "active",
        "awaiting_customer",
        "human_takeover",
        "resolved",
        "opted_out",
        "closed"
      ])
      .optional(),
    outcome: StructuredOutcomeSchema.optional(),
    actionStatus: z.enum(["pending", "succeeded", "failed", "unknown"]).optional(),
    actionMode: z.enum(["simulator", "tms"]).optional()
  })
  .strict();

export const OpsConversationSchema = z
  .object({
    id: z.string().uuid(),
    awb: z.string(),
    brand: z.string(),
    state: z.enum([
      "new",
      "active",
      "awaiting_customer",
      "human_takeover",
      "resolved",
      "opted_out",
      "closed"
    ]),
    language: z.enum(["en", "hi", "hinglish", "ta", "unknown"]),
    failureReason: z.enum([
      "CUSTOMER_NOT_REACHABLE",
      "ADDRESS_ISSUE",
      "FUTURE_DELIVERY_REQUESTED",
      "CUSTOMER_REFUSED",
      "COD_NOT_READY",
      "UNKNOWN"
    ]),
    messages: z.array(ConversationMessageSchema),
    outcome: StructuredOutcomeSchema.optional(),
    reminderCount: z.number().int().nonnegative(),
    ownerOperatorId: z.string().optional(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
    takeover: z
      .object({
        conversationId: z.string().uuid(),
        operatorId: z.string(),
        takenAt: z.string().datetime(),
        active: z.boolean()
      })
      .optional()
  })
  .strict();

export const ShipmentTimelineEventSchema = z
  .object({
    id: z.string().uuid(),
    awb: z.string(),
    type: z.string(),
    occurredAt: z.string().datetime(),
    summary: z.string()
  })
  .strict();

export const OpsMetricsSchema = z
  .object({
    totalShipments: z.number().int().nonnegative(),
    openNdr: z.number().int().nonnegative(),
    activeConversations: z.number().int().nonnegative(),
    humanTakeovers: z.number().int().nonnegative(),
    confirmedActions: z.number().int().nonnegative(),
    pendingActions: z.number().int().nonnegative(),
    failedOrUnknownActions: z.number().int().nonnegative(),
    simulator: z.boolean()
  })
  .strict();

export const OpsShipmentListResponseSchema = z
  .object({
    shipments: z.array(OpsShipmentSchema),
    total: z.number().int().nonnegative()
  })
  .strict();

export const OpsShipmentQuerySchema = z
  .object({
    search: z.string().trim().max(100).optional(),
    status: z
      .enum([
        "ndr_open",
        "reattempt_scheduled",
        "address_updated",
        "prepaid",
        "rto",
        "opted_out",
        "new",
        "active",
        "awaiting_customer",
        "human_takeover",
        "resolved",
        "closed"
      ])
      .optional(),
    reason: z
      .enum([
        "CUSTOMER_NOT_REACHABLE",
        "ADDRESS_ISSUE",
        "FUTURE_DELIVERY_REQUESTED",
        "CUSTOMER_REFUSED",
        "COD_NOT_READY",
        "UNKNOWN"
      ])
      .optional(),
    language: z.enum(["en", "hi", "hinglish", "ta", "unknown"]).optional(),
    page: z.coerce.number().int().min(1).default(1),
    page_size: z.coerce.number().int().min(1).max(100).default(50)
  })
  .strict();

export const OpsConversationResponseSchema = z
  .object({ conversation: OpsConversationSchema })
  .strict();

export const OpsConversationListItemSchema = z
  .object({
    id: z.string().uuid(),
    awb: z.string().min(1),
    brand: z.string(),
    state: z.enum([
      "new",
      "active",
      "awaiting_customer",
      "human_takeover",
      "resolved",
      "opted_out",
      "closed"
    ]),
    language: z.enum(["en", "hi", "hinglish", "ta", "unknown"]),
    failureReason: z.enum([
      "CUSTOMER_NOT_REACHABLE",
      "ADDRESS_ISSUE",
      "FUTURE_DELIVERY_REQUESTED",
      "CUSTOMER_REFUSED",
      "COD_NOT_READY",
      "UNKNOWN"
    ]),
    messageCount: z.number().int().nonnegative(),
    updatedAt: z.string().datetime()
  })
  .strict();

export const OpsConversationListResponseSchema = z
  .object({ conversations: z.array(OpsConversationListItemSchema) })
  .strict();

export const OpsTimelineResponseSchema = z
  .object({ events: z.array(ShipmentTimelineEventSchema) })
  .strict();

export const OpsMetricsResponseSchema = z
  .object({ metrics: OpsMetricsSchema })
  .strict();

export const OperatorRequestSchema = z.object({}).strict();

export const OperatorMessageRequestSchema = z
  .object({
    text: z.string().trim().min(1).max(4000)
  })
  .strict();

export const OutcomeReviewRequestSchema = z
  .object({
    decision: z.enum(["approve", "reject"])
  })
  .strict();

export const CustomerChatStartRequestSchema = z
  .object({ awb: z.string().trim().min(1).max(100) })
  .strict();

export const CustomerChatMessageRequestSchema = z
  .object({
    text: z.string().trim().min(1).max(4000),
    message_id: z.string().min(1).max(200)
  })
  .strict();

export const CustomerChatStartResponseSchema = z
  .object({
    conversation_id: z.string().uuid(),
    messages: z.array(z.object({ text: z.string() }).strict())
  })
  .strict();

export const CustomerChatMessageResponseSchema = z
  .object({
    messages: z.array(z.object({ text: z.string() }).strict()),
    duplicate: z.boolean().optional()
  })
  .strict();
