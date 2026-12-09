import { expect, it, vi } from "vitest";
import { DirectClient } from "../src/server/integrations/yandex-direct";
import { DirectCampaignInventory } from "../src/server/integrations/direct-campaign-inventory";
import { mutateDirect } from "../src/server/integrations/direct-mutation";

it("защитное чтение различает OFF и SUSPENDED и сохраняет длинный номер", async () => {
  const api=vi.fn<typeof fetch>(async()=>new Response('{"result":{"Campaigns":[{"Id":9007199254740993,"State":"OFF"}]}}'));
  const inventory=new DirectCampaignInventory(new DirectClient({token:"fixture",fetcher:api}));
  expect(await inventory.stateById("9007199254740993")).toEqual({id:"9007199254740993",state:"OFF"});
  expect(String(api.mock.calls[0]![1]?.body)).toContain('"Ids":[9007199254740993]');
});
it("команда защитной остановки принимает точный длинный номер кампании", async () => {
  const api=vi.fn<typeof fetch>(async()=>new Response('{"result":{"SuspendResults":[{"Id":9007199254740993}]}}'));
  expect(await mutateDirect(new DirectClient({token:"fixture",fetcher:api}),"campaigns","suspend",{SelectionCriteria:{Ids:["9007199254740993"]}},1)).toEqual([{index:0,status:"applied",id:"9007199254740993",warnings:[]}]);
});
it.each([{Campaigns:[]},{Campaigns:[{Id:778,State:"SUSPENDED"}]},{Campaigns:[{Id:777,State:"SUSPENDED"}],LimitedBy:1},{Campaigns:[{Id:777,State:"UNKNOWN"}]}])("неполное или чужое защитное чтение не считается остановкой: %j", async result => {
  const inventory=new DirectCampaignInventory(new DirectClient({token:"fixture",fetcher:async()=>Response.json({result})}));
  await expect(inventory.stateById(777)).rejects.toThrow();
});
