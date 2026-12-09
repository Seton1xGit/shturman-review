import {describe,expect,it,vi} from "vitest";
import {DirectClient,DirectError} from "../src/server/integrations/yandex-direct";
import {DirectPrerequisites} from "../src/server/integrations/direct-prerequisites";

const entry=(id:number,name:string,parent:number|null)=>({GeoRegionId:id,GeoRegionName:name,ParentId:parent});
const catalog=()=>({GeoRegions:[entry(0,"Все",null),entry(225,"Россия",0),entry(11162,"Свердловская область",225),entry(54,"Екатеринбург",11162)]});
const city=()=>({GeoRegionId:54,GeoRegionName:"Екатеринбург",ParentGeoRegionNames:{Items:["Свердловская область","Урал"]}});
function fixture(geoPages:unknown[]=[{}],dictionary:unknown=catalog()){
 let page=0;
 const fetcher=vi.fn<typeof fetch>(async(_url,options)=>{
  const request=JSON.parse(String(options?.body));
  return Response.json({result:request.method==="get"?dictionary:geoPages[page++]});
 });
 return {api:new DirectPrerequisites(new DirectClient({token:"live-shape-fixture",fetcher})),fetcher};
}
function methods(fetcher:ReturnType<typeof fixture>["fetcher"]){return fetcher.mock.calls.map(([,options])=>JSON.parse(String(options?.body)).method);}

describe("Форматы настоящего справочника регионов",()=>{
 it("принимает страну с явным пустым родителем и сохраняет её номер",async()=>{
  const {api,fetcher}=fixture([{GeoRegions:[{GeoRegionId:225,GeoRegionName:"Россия",ParentGeoRegionNames:{Items:[""]}}]}]);
  expect(await api.verifyRegions([225])).toEqual([{id:225,name:"Россия",parents:[]}]);expect(methods(fetcher)).toEqual(["getGeoRegions"]);
 });
 it("убирает пустые подписи родителей, сохраняя настоящие",async()=>{
  const {api}=fixture([{GeoRegions:[{...city(),ParentGeoRegionNames:{Items:[" "," Свердловская область ",""]}}]}]);
  expect(await api.verifyRegions([54])).toEqual([{id:54,name:"Екатеринбург",parents:["Свердловская область"]}]);
 });
 it.each([[null],[1],["\n"]].map(Items=>({Items})))("по-прежнему отклоняет повреждённые подписи родителей $Items",async ({Items})=>{
  const {api}=fixture([{GeoRegions:[{...city(),ParentGeoRegionNames:{Items}}]}]);await expect(api.verifyRegions([54])).rejects.toBeInstanceOf(DirectError);
 });
 it("после пустого объекта поиска читает настоящий тип полного справочника",async()=>{
  const {api,fetcher}=fixture();
  expect(await api.findRegions(" Екатеринбург ")).toEqual([{id:54,name:"Екатеринбург",parents:["Свердловская область","Россия"]}]);
  expect(methods(fetcher)).toEqual(["getGeoRegions","get"]);
  expect(JSON.parse(String(fetcher.mock.calls[1]![1]?.body))).toEqual({method:"get",params:{DictionaryNames:["GeoRegions"]}});
  expect(String(fetcher.mock.calls[1]![0])).toBe("https://api.direct.yandex.com/json/v501/dictionaries");
 });
 it("сравнивает русские названия без регистра и различия е/ё",async()=>{
  const data=catalog();data.GeoRegions.push(entry(55,"Берёзовский",11162));
  const {api}=fixture([{}],data);expect((await api.findRegions("БЕРЕЗОВСКИЙ")).map(row=>row.id)).toEqual([55]);
 });
 it("оставляет отсутствие совпадений пустым и не подставляет страну",async()=>{
  const {api,fetcher}=fixture();expect(await api.findRegions("Несуществующий")).toEqual([]);expect(methods(fetcher)).toEqual(["getGeoRegions","get"]);
 });
 it("никогда не предлагает мировой номер 0",async()=>{
  expect(await fixture().api.findRegions("Все")).toEqual([]);
 });
 it("сохраняет одноимённые города с разными родителями",async()=>{
  const data=catalog();data.GeoRegions.push(entry(55,"Екатеринбург",225));const {api}=fixture([{}],data);
  const rows=await api.findRegions("Екатеринбург");expect(rows.map(row=>row.id).sort()).toEqual([54,55]);expect(new Set(rows.map(row=>row.parents.join("/"))).size).toBe(2);
 });
 it("просит уточнить название вместо усечения 51 совпадения",async()=>{
  const data=catalog();data.GeoRegions.push(...Array.from({length:51},(_,i)=>entry(1000+i,`Мирный ${i}`,225)));
  const {api}=fixture([{}],data);await expect(api.findRegions("Мирный")).rejects.toMatchObject({status:409});
 });
 it.each([
  {label:"нет справочника",data:{}},
  {label:"пустой справочник",data:{GeoRegions:[]}},
  {label:"повтор номера",data:{GeoRegions:[entry(54,"Город",null),entry(54,"Другой",null)]}},
  {label:"неизвестный родитель",data:{GeoRegions:[entry(54,"Город",999)]}},
  {label:"цикл",data:{GeoRegions:[entry(54,"Первый",55),entry(55,"Второй",54)]}},
  {label:"мировой узел с родителем",data:{GeoRegions:[entry(0,"Все",54),entry(54,"Город",0)]}},
  {label:"нет названия",data:{GeoRegions:[entry(54,"",null)]}},
  {label:"номер строкой",data:{GeoRegions:[{...entry(54,"Город",null),GeoRegionId:"54"}]}},
  {label:"родитель строкой",data:{GeoRegions:[{...entry(54,"Город",null),ParentId:"0"}]}},
  {label:"признак усечения",data:{...catalog(),LimitedBy:4}},
 ])("не использует повреждённый запасной справочник: $label",async({data})=>{
  const {api,fetcher}=fixture([{}],data);await expect(api.findRegions("Город")).rejects.toBeInstanceOf(DirectError);expect(methods(fetcher)).toEqual(["getGeoRegions","get"]);
 });
 it("ограничивает объём полного справочника",async()=>{
  const data={GeoRegions:Array.from({length:50001},(_,i)=>entry(i+1,"Город",null))};
  const {api,fetcher}=fixture([{}],data);await expect(api.findRegions("Город")).rejects.toBeInstanceOf(DirectError);expect(methods(fetcher)).toEqual(["getGeoRegions","get"]);
 });
 it("отклоняет слишком длинную цепочку родителей",async()=>{
  const data={GeoRegions:Array.from({length:67},(_,i)=>entry(i+1,"Город",i===0?null:i))};
  const {api,fetcher}=fixture([{}],data);await expect(api.findRegions("Город")).rejects.toBeInstanceOf(DirectError);expect(methods(fetcher)).toEqual(["getGeoRegions","get"]);
 });
 it("не скрывает повреждённый основной ответ запасным поиском",async()=>{
  const {api,fetcher}=fixture([{GeoRegions:null}]);await expect(api.findRegions("Город")).rejects.toBeInstanceOf(DirectError);expect(methods(fetcher)).toEqual(["getGeoRegions"]);
 });
 it("не заменяет неполную следующую страницу справочником",async()=>{
  const {api,fetcher}=fixture([{GeoRegions:[city()],LimitedBy:1},{}]);await expect(api.findRegions("Город")).rejects.toBeInstanceOf(DirectError);expect(methods(fetcher)).toEqual(["getGeoRegions","getGeoRegions"]);
 });
 it("не использует запасной поиск при проверке выбранного номера",async()=>{
  const {api,fetcher}=fixture();await expect(api.verifyRegions([54])).rejects.toBeInstanceOf(DirectError);expect(methods(fetcher)).toEqual(["getGeoRegions"]);
 });
 it("сохраняет прежний путь для явного пустого массива",async()=>{
  const {api,fetcher}=fixture([{GeoRegions:[]}]);expect(await api.findRegions("Город")).toEqual([]);expect(methods(fetcher)).toEqual(["getGeoRegions"]);
 });
 it("одновременные поиски используют одну загрузку справочника",async()=>{
  const {api,fetcher}=fixture([{},{}]);const rows=await Promise.all([api.findRegions("Екатеринбург"),api.findRegions("Россия")]);expect(rows.map(row=>row[0]?.id)).toEqual([54,225]);expect(methods(fetcher).filter(method=>method==="get")).toHaveLength(1);
 });
 it("изменение возвращённой подписи не повреждает сохранённый справочник",async()=>{
  const {api,fetcher}=fixture([{},{}]);const first=await api.findRegions("Екатеринбург");first[0]!.parents.push("Подмена");first[0]!.name="Подмена";
  expect(await api.findRegions("Екатеринбург")).toEqual([{id:54,name:"Екатеринбург",parents:["Свердловская область","Россия"]}]);expect(methods(fetcher).filter(method=>method==="get")).toHaveLength(1);
 });
 it("ошибка загрузки не вызывает автоматический повтор и не остаётся навсегда",async()=>{
  let attempts=0;const fetcher=vi.fn<typeof fetch>(async(_url,options)=>{const request=JSON.parse(String(options?.body));if(request.method==="getGeoRegions")return Response.json({result:{}});attempts++;return attempts===1?new Response(null,{status:500}):Response.json({result:catalog()});});
  const api=new DirectPrerequisites(new DirectClient({token:"fixture",fetcher}));await expect(api.findRegions("Екатеринбург")).rejects.toBeInstanceOf(DirectError);expect(attempts).toBe(1);expect((await api.findRegions("Екатеринбург"))[0]?.id).toBe(54);expect(attempts).toBe(2);
 });
});
