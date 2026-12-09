"use client";
import { useState } from "react";
import { CustomerAttributionStatusPanel } from "./customer-attribution-status";
import { CustomerProjectionStatusPanel } from "./customer-projection-status";

export function CustomerPaymentStatusPanels(props:{businessId:string;personId:string;customerReference?:string;testMode:boolean;blocked:boolean}){
  const [confirmed,setConfirmed]=useState(false);
  return <>
    <CustomerAttributionStatusPanel businessId={props.businessId} personId={props.personId} testMode={props.testMode} blocked={props.blocked} onConfirmed={setConfirmed}/>
    <CustomerProjectionStatusPanel {...props} attributionConfirmed={confirmed&&!props.blocked}/>
  </>;
}
