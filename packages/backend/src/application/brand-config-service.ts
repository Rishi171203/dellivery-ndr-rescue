import {
  BrandConfigurationSchema,
  defaultBrandConfiguration,
  type BrandConfiguration
} from "@dellivery/shared";
import type { ConversationRepository } from "../persistence/repository.js";

export class BrandConfigurationService {
  constructor(private readonly repository: ConversationRepository) {}

  async getOrCreate(brand: string): Promise<BrandConfiguration> {
    const key = normalizeBrand(brand);
    if (!key) throw new Error("Brand is required");

    const stored = await this.repository.getBrandConfiguration(key);
    if (stored) {
      const parsed = BrandConfigurationSchema.safeParse(stored);
      if (!parsed.success || normalizeBrand(parsed.data.brand) !== key) {
        throw new Error("Stored brand configuration is invalid");
      }
      return parsed.data;
    }

    const configuration = defaultBrandConfiguration(brand.trim());
    await this.repository.saveBrandConfiguration(configuration);
    return configuration;
  }

  async list(): Promise<BrandConfiguration[]> {
    const stored = await this.repository.listBrandConfigurations();
    return stored.map((configuration) => {
      const parsed = BrandConfigurationSchema.safeParse(configuration);
      if (!parsed.success) throw new Error("Stored brand configuration is invalid");
      return parsed.data;
    });
  }

  async save(input: unknown, pathBrand?: string): Promise<BrandConfiguration> {
    const parsed = BrandConfigurationSchema.safeParse(input);
    if (!parsed.success) throw new Error("Invalid brand configuration");
    const configuration = parsed.data;
    if (
      pathBrand !== undefined &&
      normalizeBrand(pathBrand) !== normalizeBrand(configuration.brand)
    ) {
      throw new Error("Brand path does not match configuration");
    }
    await this.repository.saveBrandConfiguration(configuration);
    return configuration;
  }
}

export function normalizeBrand(brand: string): string {
  return brand.trim().toLocaleLowerCase();
}

export function isBrandRecoveryActionAllowed(
  configuration: BrandConfiguration,
  action: "reattempt" | "address_update" | "prepaid" | "rto"
): boolean {
  return configuration.allowedRecoveryActions.includes(action);
}
