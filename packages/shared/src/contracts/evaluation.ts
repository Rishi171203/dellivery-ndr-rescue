import { z } from "zod";

export const CreateEvaluationConversationRequestSchema = z
  .object({
    awb: z.string().trim().min(1),
    tms_api_key: z.string().min(1)
  })
  .strict();

export const SendEvaluationMessageRequestSchema = z
  .object({
    text: z.string().trim().min(1)
  })
  .strict();

export const EvaluationMessagesResponseSchema = z
  .object({
    messages: z.array(
      z
        .object({
          text: z.string()
        })
        .strict()
    )
  })
  .strict();

export const CreateEvaluationConversationResponseSchema =
  EvaluationMessagesResponseSchema.extend({
    conversation_id: z.string().uuid()
  }).strict();

export type CreateEvaluationConversationRequest = z.infer<
  typeof CreateEvaluationConversationRequestSchema
>;
export type SendEvaluationMessageRequest = z.infer<
  typeof SendEvaluationMessageRequestSchema
>;
export type EvaluationMessagesResponse = z.infer<
  typeof EvaluationMessagesResponseSchema
>;
export type CreateEvaluationConversationResponse = z.infer<
  typeof CreateEvaluationConversationResponseSchema
>;
