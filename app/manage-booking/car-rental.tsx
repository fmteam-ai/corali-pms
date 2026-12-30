import {carRental} from "../../scripts/car-rental-core.mjs";

/** Owner 30/12/2026: car rental in Paros (partner link; Greek site for Greek, English site otherwise). */
export function CarRental({lang}:{lang:string}){
 const c=carRental(lang);
 return <section className="carRental" data-car-rental><span aria-hidden="true">🚗</span><div><h2>{c.title}</h2><p>{c.body}</p><a className="secondaryButton" href={c.url} target="_blank" rel="noopener sponsored">{c.button} ↗</a></div></section>;
}
