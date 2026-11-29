/** Printed names also group alternate-art catalog entries before server facts arrive. */
export function sameObservedCard(a:{cardId?:number;passcode?:number;name?:string|null},b:{cardId?:number;passcode?:number;name?:string|null}) {
  const left=a.cardId??a.passcode,right=b.cardId??b.passcode;
  const fold=(name?:string|null)=>name?.normalize('NFKC').trim().toLowerCase().replace(/\s+/g,' ');
  return !!left&&left===right||!!fold(a.name)&&fold(a.name)===fold(b.name);
}
