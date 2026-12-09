import type { KeyObject } from 'node:crypto';
export interface DesktopBinding {owner:string;attemptId:string;connectionId:string;connectionVersion:string;clientId:string;login:string;expiresAt:number}
export function desktopSigningKey(rpcKey:string):KeyObject;
export function desktopPublicKey(privateKey:KeyObject):string;
export function signDesktopPermission(privateKey:KeyObject,purpose:'start'|'stop'|'status'|'browser'|'view',binding:DesktopBinding,now?:number):string;
export function desktopBindingKey(binding:DesktopBinding):string;
export function desktopBinding(value:unknown):DesktopBinding;
export class DesktopPermissionGuard { constructor(publicKey:string);accept(token:string,purpose:string,now?:number):DesktopBinding }
