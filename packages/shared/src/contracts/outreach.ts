import { z } from "zod";

export const OutreachJobTypeSchema = z.enum(["initial_outreach", "reminder"]);
export const OutreachJobStatusSchema = z.enum([
  "pending",
  "processing",
  "sent",
  "failed",
  "cancelled"
]);

export const OutreachJobSchema = z
  .object({
    id: z.string().uuid(),
    idempotencyKey: z.string().min(1).max(200),
    type: OutreachJobTypeSchema,
    status: OutreachJobStatusSchema,
    awb: z.string().min(1).max(100),
    ndrEventId: z.string().min(1).max(200),
    conversationId: z.string().uuid().optional(),
    scheduledAt: z.string().datetime(),
    targetBy: z.string().datetime().optional(),
    nextAttemptAt: z.string().datetime().optional(),
    sentAt: z.string().datetime().optional(),
    attemptCount: z.number().int().nonnegative(),
    lastAttemptAt: z.string().datetime().optional(),
    leaseUntil: z.string().datetime().optional(),
    lastError: z.string().max(120).optional(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime()
  })
  .strict();

export const OutreachJobListResponseSchema = z
  .object({ jobs: z.array(OutreachJobSchema) })
  .strict();
