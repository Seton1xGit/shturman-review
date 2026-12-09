import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { installationDetails } from "../src/components/analytics-installation";

const details={connectionId:randomUUID(),counterId:81,site:"salon.example.test",code:"<script>counter()</script>",checkedAt:"2026-11-17T11:00:00.000Z",installationVerified:false};
it("принимает подготовленный код и не переносит посторонние поля ответа в состояние экрана",()=>{
  expect(installationDetails.parse({...details,tokens_envelope:"not-for-browser-state"})).toEqual(details);
});
it.each([{code:""},{code:"x".repeat(65537)},{counterId:0},{counterId:Number.MAX_SAFE_INTEGER+1},{connectionId:"other"},{checkedAt:"not-a-date"},{installationVerified:true}])("отвергает неподходящий код или недоказанный статус %j",change=>{
  expect(installationDetails.safeParse({...details,...change}).success).toBe(false);
});
