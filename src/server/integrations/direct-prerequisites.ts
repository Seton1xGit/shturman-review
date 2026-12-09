import { z } from "zod";
import { DomainError } from "../errors";
import { DirectClient, DirectError } from "./yandex-direct";

const regionId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const regionLabel = z.string().refine(value => !/[\x00-\x1f\x7f]/.test(value)).trim().max(512);
const regionName = regionLabel.min(1);
const pageSchema = z.object({
  GeoRegions: z.array(z.object({
    GeoRegionId: regionId,
    GeoRegionName: regionName,
    ParentGeoRegionNames: z.object({ Items: z.array(regionLabel).max(50) }).nullable(),
  })).max(100),
  LimitedBy: regionId.optional(),
});

export type DirectRegion = { id: number; name: string; parents: string[] };

/** Read-only prerequisites. Never infer a region ID from an ambiguous name. */
const catalogRegionSchema = z.object({
  GeoRegionId: z.number().int().nonnegative().safe(), GeoRegionName: regionName,
  ParentId: z.number().int().nonnegative().safe().nullable(),
});
const catalogSchema = z.object({ GeoRegions: z.array(catalogRegionSchema).min(1).max(50000), LimitedBy: z.never().optional() });
type CatalogRegion = z.infer<typeof catalogRegionSchema>;
const normalizedName = (name: string) => name.normalize("NFKC").toLocaleLowerCase("ru-RU").replaceAll("ё", "е");

export class DirectPrerequisites {
  private catalogPromise?: Promise<Map<number, CatalogRegion>>;
  constructor(private readonly client: DirectClient) {}

  async findRegions(name: string): Promise<DirectRegion[]> {
    if (typeof name !== "string" || /[\x00-\x1f\x7f]/.test(name) || name.trim().length < 2 || name.trim().length > 128) {
      throw new DomainError("Укажите название региона: от 2 до 128 символов.");
    }
    return this.readRegions({ Name: name.trim() });
  }

  async verifyRegions(ids: number[]): Promise<DirectRegion[]> {
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > 50 || new Set(ids).size !== ids.length || Array.from(ids).some(id => !Number.isSafeInteger(id) || id <= 0)) {
      throw new DomainError("Выберите от 1 до 50 разных регионов.");
    }
    const selected = [...ids];
    const regions = await this.readRegions({ RegionIds: selected });
    const byId = new Map(regions.map(region => [region.id, region]));
    if (regions.some(region => !selected.includes(region.id))) throw new DirectError("Директ вернул незапрошенные регионы.");
    if (selected.some(id => !byId.has(id))) throw new DomainError("Выбранный регион больше не доступен. Выберите регионы заново.", 409);
    return selected.map(id => byId.get(id)!);
  }

  private async readRegions(selection: { Name: string } | { RegionIds: number[] }): Promise<DirectRegion[]> {
    const regions: DirectRegion[] = [];
    const seen = new Set<number>();
    let offset = 0;
    for (let page = 0; page < 20; page++) {
      const raw = await this.client.call("dictionaries", "getGeoRegions", {
        SelectionCriteria: selection,
        FieldNames: ["GeoRegionId", "GeoRegionName", "ParentGeoRegionNames"],
        Page: { Limit: 100, Offset: offset },
      });
      if ("Name" in selection && page === 0 && raw && typeof raw === "object" && !Array.isArray(raw) && Object.keys(raw).length === 0) {
        return this.searchCatalog(selection.Name);
      }
      const parsed = pageSchema.safeParse(raw);
      if (!parsed.success) throw new DirectError("Директ вернул неполные сведения о регионах.");
      const result = parsed.data;
      for (const region of result.GeoRegions) {
        if (seen.has(region.GeoRegionId)) throw new DirectError("Директ вернул повторяющиеся регионы.");
        seen.add(region.GeoRegionId);
        regions.push({ id: region.GeoRegionId, name: region.GeoRegionName, parents: (region.ParentGeoRegionNames?.Items ?? []).filter(name => name.length > 0) });
      }
      if (result.LimitedBy === undefined) return regions;
      if (result.GeoRegions.length === 0 || result.LimitedBy !== offset + result.GeoRegions.length) {
        throw new DirectError("Директ вернул неполную последовательность регионов.");
      }
      offset = result.LimitedBy;
    }
    throw new DomainError("Слишком много совпадений. Уточните название региона.", 409);
  }

  private async searchCatalog(name: string): Promise<DirectRegion[]> {
    // Public dictionary data stays within this reader; caller-owned results are fresh objects.
    this.catalogPromise ??= this.loadCatalog().catch(error => { this.catalogPromise = undefined; throw error; });
    const catalog = await this.catalogPromise;
    const query = normalizedName(name);
    const matches = [...catalog.values()].filter(region => region.GeoRegionId > 0 && normalizedName(region.GeoRegionName).includes(query));
    if (matches.length > 50) throw new DomainError("Слишком много совпадений. Уточните название региона.", 409);
    matches.sort((a, b) => a.GeoRegionName.localeCompare(b.GeoRegionName, "ru") || a.GeoRegionId - b.GeoRegionId);
    return matches.map(region => {
      const parents: string[] = [];
      let parentId = region.ParentId;
      while (parentId !== null && parentId !== 0) {
        const parent = catalog.get(parentId)!;
        parents.push(parent.GeoRegionName);
        parentId = parent.ParentId;
      }
      return { id: region.GeoRegionId, name: region.GeoRegionName, parents };
    });
  }

  private async loadCatalog(): Promise<Map<number, CatalogRegion>> {
    const raw = await this.client.call("dictionaries", "get", { DictionaryNames: ["GeoRegions"] });
    const parsed = catalogSchema.safeParse(raw);
    if (!parsed.success) throw new DirectError("Директ вернул неполный справочник регионов.");
    const catalog = new Map<number, CatalogRegion>();
    for (const region of parsed.data.GeoRegions) {
      if (catalog.has(region.GeoRegionId)) throw new DirectError("Директ вернул повторяющиеся номера в справочнике регионов.");
      if (region.GeoRegionId === 0 && region.ParentId !== null) throw new DirectError("Директ вернул неверный корень справочника регионов.");
      catalog.set(region.GeoRegionId, region);
    }
    for (const region of catalog.values()) {
      const seen = new Set<number>();
      let current = region;
      for (let depth = 0; current.ParentId !== null && current.ParentId !== 0; depth++) {
        if (depth >= 64 || seen.has(current.GeoRegionId)) throw new DirectError("Директ вернул циклическую или слишком длинную цепочку регионов.");
        seen.add(current.GeoRegionId);
        const parent = catalog.get(current.ParentId);
        if (!parent) throw new DirectError("Директ не вернул родительский регион.");
        current = parent;
      }
    }
    return catalog;
  }
}
