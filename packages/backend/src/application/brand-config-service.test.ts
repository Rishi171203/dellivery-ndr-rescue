import { describe, expect, it } from "vitest";
import {
  BrandConfigurationSchema,
  defaultBrandConfiguration
} from "@dellivery/shared";
import { MemoryConversationRepository } from "../persistence/memory-repository.js";
import { BrandConfigurationService } from "./brand-config-service.js";

describe("brand configuration service", () => {
  it("creates and persists conservative defaults per brand", async () => {
    const repository = new MemoryConversationRepository();
    const service = new BrandConfigurationService(repository);

    const configuration = await service.getOrCreate("Northwind");

    expect(configuration).toMatchObject({
      brand: "Northwind",
      displayName: "Northwind",
      supportedLanguages: ["en", "hi", "hinglish", "ta"],
      allowedRecoveryActions: ["reattempt", "address_update", "prepaid", "rto"],
      reminderPolicy: { enabled: true, maxReminders: 1 },
      optOutPolicy: { permanentSuppression: true },
      addressPolicy: {
        requirePincode: true,
        requireServiceabilityCheck: true
      }
    });
    expect(await repository.getBrandConfiguration("northwind")).toEqual(configuration);
  });

  it("validates configurations before saving and isolates brands", async () => {
    const repository = new MemoryConversationRepository();
    const service = new BrandConfigurationService(repository);
    const alpha = defaultBrandConfiguration("Alpha");
    const beta = defaultBrandConfiguration("Beta");
    const alphaPolicy = {
      ...alpha,
      displayName: "Alpha Delivery",
      allowedRecoveryActions: ["reattempt"] as const
    };
    const betaPolicy = {
      ...beta,
      communicationTone: "professional" as const,
      allowedRecoveryActions: ["prepaid"] as const
    };

    await service.save(alphaPolicy);
    await service.save(betaPolicy);

    expect((await service.getOrCreate("ALPHA")).allowedRecoveryActions)
      .toEqual(["reattempt"]);
    expect((await service.getOrCreate("Beta")).allowedRecoveryActions)
      .toEqual(["prepaid"]);
    expect((await service.list()).map((item) => item.brand)).toEqual([
      "Alpha",
      "Beta"
    ]);

    await expect(
      service.save({
        ...alphaPolicy,
        addressPolicy: {
          requirePincode: false,
          requireServiceabilityCheck: true
        }
      })
    ).rejects.toThrow("Invalid brand configuration");
    await expect(service.save(betaPolicy, "Alpha"))
      .rejects.toThrow("Brand path does not match configuration");
    expect(BrandConfigurationSchema.safeParse({
      ...alphaPolicy,
      supportedLanguages: ["en", "en"]
    }).success).toBe(false);
  });
});
