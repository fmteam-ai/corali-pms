import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import test from "node:test";
import {PGlite} from "@electric-sql/pglite";
import {sellableForArrival} from "../scripts/room-ready-core.mjs";

test("every public availability query binds the exact PostgreSQL parameters",async()=>{
 const source=readFileSync("lib/public-rate.ts","utf8");
 const queries=[...source.matchAll(/db\(\)\.query\(`([\s\S]*?)`,\[([^\]]*)\]\)/g)];
 // 12 = 11 + the one-night surcharge rules (v207.7, read only for 1-night stays) + the closed periods (v208) − the mandatory
 // charges, now the named MANDATORY_CHARGES_SQL shared with stayCharges (bound below)
// 13 = 12 + the sold-out cards' room types (owner 02/01/2027, «να εμφανιζεται ως sold out»)
 assert.equal(queries.length,13);
 // owner 02/01/2027: the room card columns shared by the free-rooms query and the sold-out cards
 const cardColumns=source.match(/const ROOM_CARD_COLUMNS=`([^`]*)`/);
 assert.ok(cardColumns,"ROOM_CARD_COLUMNS");
 const values:Record<string,string|number>={"input.ownerId":"hotel-corali","CLOSED_PERIOD_KIND":"closed_period","input.checkIn":"2026-09-30","input.checkOut":"2026-10-08","input.adults":2,"input.lang":"en","Date.now()":Date.now(),"input.excludeBookingId??0":0,"Math.ceil((input.adults+input.children)/input.rooms)":2,"couponCode":"BDAY-TEST","hotelToday()":"2026-09-30"};
 const database=new PGlite();
 try{
  await database.exec(readFileSync("server/postgres-schema.sql","utf8"));
  for(const [index,match] of queries.entries()){
   const expressions=match[2].split(/,(?![^()]*\))/).map(s=>s.trim());
   const args=expressions.map(expr=>{assert.ok(expr in values,`query ${index}: unknown ${expr}`);return values[expr]});
   // v186: the shared «room ready» rule is interpolated into the room query.
   const sql=match[1].replace(/\$\{ROOM_CARD_COLUMNS\}/g,cardColumns[1]).replace(/\$\{sellableForArrival\("(\$\d+)","(\$\d+)","(\$\d+)"\)\}/g,(_,a,b,c)=>sellableForArrival(a,b,c));
   assert.ok(!sql.includes("${"),`query ${index}: uninterpolated expression`);
   await database.query(sql,args);
  }
  // v208: the mandatory charges query (engine and reception stayCharges) with its parameters [owner, check-in, check-out]
  const charges=source.match(/const MANDATORY_CHARGES_SQL=`([^`]*)`/);
  assert.ok(charges,"MANDATORY_CHARGES_SQL");
  assert.equal([...source.matchAll(/db\(\)\.query\(MANDATORY_CHARGES_SQL,\[([^\]]*)\]\)/g)].map(m=>m[1].replace(/\s/g,"")).join("|"),"ownerId,checkIn,checkOut|input.ownerId,input.checkIn,input.checkOut");
  await database.query(charges[1],["hotel-corali","2026-09-30","2026-10-08"]);
 }finally{await database.close()}
});
