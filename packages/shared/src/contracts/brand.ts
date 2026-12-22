import { z } from "zod";
import type { BrandConfiguration } from "../domain/models.js";

const uniqueArray = <T extends z.ZodType>(
  schema: T,
  max: number,
  min = 1
) =>
  z.array(schema).min(min).max(max).refine(
    (values) => new Set(values).size === values.length,
    "Values must be unique"
  );

export const BrandConfigurationSchema = z
  .object({
    brand: z.string().trim().min(1).max(100).refine(
      (value) => !/[\u0000-\u001f]/u.test(value),
      "Brand must not contain control characters"
    ),
    displayName: z.string().trim().min(1).max(120),
    supportedLanguages: uniqueArray(
      z.enum(["en", "hi", "hinglish", "ta"]),
      4
    ),
    communicationTone: z.enum(["warm", "professional"]),
    allowedRecoveryActions: uniqueArray(
      z.enum(["reattempt", "address_update", "prepaid", "rto"]),
      4
    ),
    reminderPolicy: z
      .object({
        enabled: z.boolean(),
        maxReminders: z.number().int().min(0).max(3),
        delayMinutes: z.number().int().min(1).max(10_080).default(1_440)
      })
      .strict(),
    outreachLimits: z
      .object({
        maxAutomatedMessagesPerConversation: z.number().int().min(1).max(30)
      })
      .strict(),
    escalationRules: z
      .object({
        ndrReasons: uniqueArray(
          z.enum([
            "CUSTOMER_NOT_REACHABLE",
            "ADDRESS_ISSUE",
            "FUTURE_DELIVERY_REQUESTED",
            "CUSTOMER_REFUSED",
            "COD_NOT_READY",
            "UNKNOWN"
          ]),
          6,
          0
        ).optional().default([])
      })
      .strict(),
    optOutPolicy: z
      .object({
        additionalPhrases: z
          .array(z.string().trim().min(2).max(60))
          .max(20)
          .refine(
            (phrases) =>
              new Set(phrases.map((phrase) => phrase.toLocaleLowerCase())).size ===
              phrases.length,
            "Opt-out phrases must be unique"
          ),
        permanentSuppression: z.literal(true)
      })
      .strict(),
    addressPolicy: z
      .object({
        requirePincode: z.literal(true),
        requireServiceabilityCheck: z.literal(true)
      })
      .strict()
  })
  .strict();

export const BrandConfigurationListResponseSchema = z
  .object({ configurations: z.array(BrandConfigurationSchema) })
  .strict();

export function defaultBrandConfiguration(brand: string): BrandConfiguration {
  return BrandConfigurationSchema.parse({
    brand: brand.trim(),
    displayName: brand.trim(),
    supportedLanguages: ["en", "hi", "hinglish", "ta"],
    communicationTone: "warm",
    allowedRecoveryActions: ["reattempt", "address_update", "prepaid", "rto"],
    reminderPolicy: { enabled: true, maxReminders: 1, delayMinutes: 1_440 },
    outreachLimits: { maxAutomatedMessagesPerConversation: 12 },
    escalationRules: { ndrReasons: [] },
    optOutPolicy: { additionalPhrases: [], permanentSuppression: true },
    addressPolicy: {
      requirePincode: true,
      requireServiceabilityCheck: true
    }
  });
}

export const BrandConfigurationRequestSchema = BrandConfigurationSchema;
