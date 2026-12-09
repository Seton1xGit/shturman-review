/** Controlled external API only; all application stores, leases and mutations remain real. */
export function preparationDirectProvider() {
  const campaigns: Record<string, unknown>[] = [], groups: Record<string, unknown>[] = [], keywords: Record<string, unknown>[] = [], ads: Record<string, unknown>[] = [];
  const calls: { service: string; method: string }[] = [];
  const control = { lostService: "", lost: false, lostBefore: false,
    before: undefined as undefined | ((service: string, method: string, signal: AbortSignal | null | undefined) => Promise<void>),
    after: undefined as undefined | ((service: string, method: string) => Promise<void>) };
  const selected = (rows: Record<string, unknown>[], selection: Record<string, unknown> = {}) => rows.filter(row =>
    (!Array.isArray(selection.Ids) || selection.Ids.some(id => String(id) === String(row.Id))) &&
    (!Array.isArray(selection.CampaignIds) || selection.CampaignIds.includes(row.CampaignId)) &&
    (!Array.isArray(selection.AdGroupIds) || selection.AdGroupIds.includes(row.AdGroupId)));
  const fetcher: typeof fetch = async (url, init) => {
    const service = new URL(String(url)).pathname.split("/").at(-1)!, body = JSON.parse(String(init?.body)), method = body.method;
    calls.push({ service, method }); await control.before?.(service, method, init?.signal);
    if (service === "clients" && method === "get") return Response.json({ result: { Clients: [{ ClientId: 123, Login: "financial-draft-fixture", CountryId: 225, Currency: "RUB", Type: "CLIENT", Archived: "NO", VatRate: 22, ForbiddenPlatform: "NONE", AvailableCampaignTypes: ["UNIFIED_CAMPAIGN"], Grants: [] }] } });
    if (service === "dictionaries" && method === "get") return Response.json({ result: { Currencies: [{ Currency: "RUB", Properties: [
      { Name: "MinDailyBudgetForPeriod", Value: "50000000" }, { Name: "MaxDailyBudgetForPeriod", Value: "10000000000000" }, { Name: "MinimumWeeklySpendLimit", Value: "300000000" },
    ] }] } });
    if (service === "dictionaries" && method === "getGeoRegions") return Response.json({ result: { GeoRegions: [{ GeoRegionId: 54, GeoRegionName: "Екатеринбург", ParentGeoRegionNames: { Items: [] } }] } });
    if (method === "get") {
      const rows = { campaigns, adgroups: groups, keywords, ads }[service];
      const name = { campaigns: "Campaigns", adgroups: "AdGroups", keywords: "Keywords", ads: "Ads" }[service];
      if (!rows || !name) throw Error("Unsupported fixture read");
      const values = selected(rows, body.params.SelectionCriteria);
      return Response.json({ result: values.length || service === "campaigns" || service === "keywords" ? { [name]: values } : {} });
    }
    if (!(["campaigns", "adgroups", "ads"].includes(service) && method === "add") && !(service === "keywords" && method === "update")) throw Error("Forbidden fixture mutation");
    const lose = control.lostService === service && !control.lost;
    if (lose) { control.lost = true; if (control.lostBefore) throw Error("Lost before apply"); }
    let id: string | number;
    if (service === "campaigns") {
      id = campaigns.length + 101; const value = structuredClone(body.params.Campaigns[0]);
      campaigns.push({ ...value, Id: id, State: "OFF", Status: "DRAFT", Type: "UNIFIED_CAMPAIGN", Currency: "RUB", Statistics: { Clicks: 0, Impressions: 0 }, UnifiedCampaign: { ...value.UnifiedCampaign, PackageBiddingStrategy: null } });
    } else if (service === "adgroups") {
      id = groups.length + 201; const value = structuredClone(body.params.AdGroups[0]);
      groups.push({ ...value, Id: id, Type: "UNIFIED_AD_GROUP", Status: "DRAFT", RestrictedRegionIds: null, NegativeKeywords: null, NegativeKeywordSharedSetIds: null, TrackingParams: null });
      keywords.push({ Id: keywords.length + 301, Keyword: "---autotargeting", CampaignId: value.CampaignId, AdGroupId: id, State: "ON", Status: "ACCEPTED", AutotargetingSettings: { Categories: { Exact: "YES", Narrow: "NO", Alternative: "NO", Accessory: "NO", Broader: "NO" }, BrandOptions: { WithoutBrands: "YES", WithAdvertiserBrand: "NO", WithCompetitorsBrand: "NO" } } });
    } else if (service === "keywords") {
      const value = body.params.Keywords[0], current = keywords.find(row => row.Id === value.Id);
      if (!current) throw Error("Unknown fixture keyword"); current.AutotargetingSettings = structuredClone(value.AutotargetingSettings); id = value.Id;
    } else {
      id = (1927321241775545764n + BigInt(ads.length)).toString();
      const value = body.params.Ads[0], material = value.ResponsiveAd, parent = groups.find(row => row.Id === value.AdGroupId)!;
      ads.push({ Id: id, CampaignId: parent.CampaignId, AdGroupId: parent.Id, Type: "RESPONSIVE_AD", State: "OFF", Status: "DRAFT", ResponsiveAd: {
        Titles: material.Titles.map((Title: string) => ({ Title })), Texts: material.Texts.map((Text: string) => ({ Text })), Href: material.Href,
        DisplayUrlPath: null, SitelinkSetId: null, AdImages: null, VideoExtensions: null, PriceExtension: null, BusinessId: null, AdExtensions: [],
      } });
    }
    await control.after?.(service, method);
    if (lose) throw Error("Lost after apply");
    return Response.json({ result: { [method === "update" ? "UpdateResults" : "AddResults"]: [{ Id: id }] } });
  };
  return { fetcher, calls, control, campaigns, groups, keywords, ads };
}
