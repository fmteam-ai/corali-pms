import { REQUIRED_CREDENTIALS } from "../../../../scripts/integration-state-core.mjs";
import { audited } from "@/lib/audit";
import Stripe from "stripe";
import nodemailer from "nodemailer";
import { z } from "zod";
import { requireApiUser } from "@/lib/auth";
import { db, withTransaction } from "@/lib/db";
import { assertTrustedOrigin } from "@/lib/security/origin";
import { providerFields, providerKeySchema } from "@/lib/provider-fields";
import { listProviders, providerCredentials, sealProviderSecrets, testEnvironment, unsealProviderSecrets, validateProviderFields } from "@/lib/provider-connections";
import { stripeKeyAllowed } from "../../../../scripts/stripe-mode-core.mjs";
import { testVivaCredentials, testWhatsAppCredentials } from "@/lib/provider-tests";
import { omadaCheck, privateController } from "../../../../scripts/omada-core.mjs";
import { openImap } from "../../../../scripts/imap-core.mjs";
import { googleSearch, recordGoogleCalls } from "@/lib/nearby-places";

const saveInput = z.object({
  providerKey: providerKeySchema,
  active: z.boolean(),
  settings: z.record(z.string(),z.string()),
  secrets: z.record(z.string(),z.string()),
  clearSecrets: z.array(z.string()).default([]),
});
const testInput = z.object({providerKey: providerKeySchema});

export async function GET() {
  const user = await requireApiUser("integrations.read");
  if (user instanceof Response) return user;
  return Response.json({ok:true,providers:await listProviders(user.ownerId)});
}

async function handlePUT(request:Request) {
  const user = await requireApiUser("integrations.write");
  if (user instanceof Response) return user;
  try {
    assertTrustedOrigin(request);
    const input = saveInput.parse(await request.json());
    // v169: «EU», « eu », «Central Europe» → eu (the field takes the short code).
    if (input.providerKey === "tuya" && typeof input.settings.dataCenter === "string") {
      const dc = input.settings.dataCenter.trim().toLowerCase();
      input.settings.dataCenter = /^central\s*europe/.test(dc) ? "eu" : /^western\s*europe/.test(dc) ? "weu" : /^(western\s*)?america/.test(dc) ? "us" : /^china/.test(dc) ? "cn" : /^india/.test(dc) ? "in" : dc;
    }
    validateProviderFields(input.providerKey,input.settings,input.secrets);
    const fields = providerFields[input.providerKey];
    if (input.clearSecrets.some(key => !(fields.secrets as readonly string[]).includes(key))) throw new Error("INVALID_FIELDS");
    await withTransaction(async client => {
      const current = await client.query<{secrets_encrypted:string;settings_json:string}>("SELECT secrets_encrypted,settings_json FROM provider_connections WHERE owner_id=$1 AND provider_key=$2 FOR UPDATE",[user.ownerId,input.providerKey]);
      // Settings the form does not show (set by «Γρήγορη σύνδεση», e.g. token expiry) are kept, not wiped on save.
      let previous:Record<string,string>={};
      try { previous=current.rows[0]?JSON.parse(current.rows[0].settings_json||"{}"):{}; } catch { previous={}; }
      const kept=Object.fromEntries(Object.entries(previous).filter(([key,value])=>!(fields.settings as readonly string[]).includes(key)&&typeof value==="string"));
      const settings={...kept,...input.settings};
      const secrets = current.rows[0] ? unsealProviderSecrets(current.rows[0].secrets_encrypted) : {};
      for (const key of input.clearSecrets) delete secrets[key];
      for (const [key,value] of Object.entries(input.secrets)) if (value.trim()) secrets[key]=value.trim();
      const required:Record<string,{secrets:string[];settings:string[]}> = {
        stripe:{secrets:["secretKey","webhookSecret"],settings:[]},viva:{secrets:["clientId","clientSecret"],settings:["environment"]},
        whatsapp:{secrets:["accessToken","verifyToken","appSecret"],settings:["phoneNumberId","businessAccountId"]},
        smtp:{secrets:["password"],settings:["host","username","from"]},mydata:{secrets:["subscriptionKey"],settings:[]},
        meta:{secrets:["appSecret","pageAccessToken"],settings:["pageId"]},tiktok:{secrets:["clientSecret"],settings:["clientKey"]},
        channelManager:{secrets:["apiKey"],settings:["propertyCode"]},openai:{secrets:["apiKey"],settings:[]},anthropic:{secrets:["apiKey"],settings:[]},googlePlaces:{secrets:["apiKey"],settings:[]},
        // v169: Tuya and IMAP were missing here, so saving them as «active» crashed (SAVE_FAILED) instead of saving.
        tuya:{secrets:["accessId","accessSecret"],settings:["dataCenter"]},imap:{secrets:[],settings:[]},
        omada:{secrets:["clientId","clientSecret"],settings:["interfaceUrl","omadacId","profile","ssid"]},
        // v204: the integration lifecycle's table is the authority for the providers it covers (one source).
        ...REQUIRED_CREDENTIALS,
      };
      if (input.providerKey==="stripe" && secrets.secretKey && !stripeKeyAllowed(secrets.secretKey, await testEnvironment(user.ownerId))) throw new Error("LIVE_KEY_IN_TEST_ENVIRONMENT");
      const needed=required[input.providerKey] ?? {secrets:[],settings:[]};
      if (input.active && (needed.secrets.some(key => !secrets[key])||needed.settings.some(key => !input.settings[key]))) throw new Error("CREDENTIALS_REQUIRED");
      const now=Date.now();
      await client.query(`INSERT INTO provider_connections(owner_id,provider_key,active,status,settings_json,secrets_encrypted,updated_by,updated_at)
        VALUES($1,$2,$3,'configured',$4,$5,$6,$7)
        ON CONFLICT(owner_id,provider_key) DO UPDATE SET active=$3,status='configured',settings_json=$4,secrets_encrypted=$5,updated_by=$6,updated_at=$7,last_test_at=NULL,last_test_result=NULL`,
        [user.ownerId,input.providerKey,input.active?1:0,JSON.stringify(settings),sealProviderSecrets(secrets),String(user.id),now]);
      await client.query("INSERT INTO provider_connection_audit(owner_id,provider_key,actor_id,action,created_at) VALUES($1,$2,$3,'settings_updated',$4)",[user.ownerId,input.providerKey,String(user.id),now]);
    });
    return Response.json({ok:true});
  } catch(error) {
    const code=error instanceof z.ZodError||error instanceof Error&&error.message==="INVALID_FIELDS"?"INVALID_INPUT":error instanceof Error&&error.message==="CREDENTIALS_REQUIRED"?"CREDENTIALS_REQUIRED":error instanceof Error&&error.message==="LIVE_KEY_IN_TEST_ENVIRONMENT"?"LIVE_KEY_IN_TEST_ENVIRONMENT":"SAVE_FAILED";
    return Response.json({ok:false,error:code},{status:code==="SAVE_FAILED"?500:400});
  }
}

async function handlePOST(request:Request) {
  const user = await requireApiUser("integrations.write");
  if (user instanceof Response) return user;
  try {
    assertTrustedOrigin(request);
    const {providerKey} = testInput.parse(await request.json());
    if (!["stripe","smtp","imap","viva","whatsapp","googlePlaces","omada"].includes(providerKey)) return Response.json({ok:false,error:"TEST_NOT_AVAILABLE"},{status:501});
    const connection=await providerCredentials(user.ownerId,providerKey);
    if (!connection?.active) return Response.json({ok:false,error:"NOT_ACTIVE"},{status:409});
    let success=false, omadaError="", omadaFound:{ssids:string[];count:number}|null=null;
    try {
      if (providerKey==="stripe") {
        const key=connection.secrets.secretKey;
        if (!key) throw new Error("MISSING_KEY");
        if (!stripeKeyAllowed(key, await testEnvironment(user.ownerId))) throw new Error("LIVE_KEY_IN_TEST_ENVIRONMENT");
        await new Stripe(key).balance.retrieve();
      } else if(providerKey==="smtp") {
        const {host,port,username,from}=connection.settings;
        if (!host||!username||!from||!connection.secrets.password) throw new Error("MISSING_FIELDS");
        await nodemailer.createTransport({host,port:Number(port||587),secure:Number(port||587)===465,auth:{user:username,pass:connection.secrets.password},connectionTimeout:8000,greetingTimeout:8000}).verify();
      } else if(providerKey==="imap") {
        const {host,port,username,mailbox}=connection.settings;
        if (!host||!username||!connection.secrets.password) throw new Error("MISSING_FIELDS");
        const p=Number(port||993), session=await openImap({host,port:p,secure:p!==143,username,password:connection.secrets.password,timeoutMs:10_000});
        try { await session.examine(mailbox||"INBOX"); } finally { await session.close(); }
      } else if(providerKey==="omada") {
        // v177: sign in, find the site and the guest SSID's PPSK profile (nothing is changed on the controller).
        const s=connection.settings;
        // v179: a controller inside the hotel is checked by the hotel's bridge (Raspberry Pi), not from here.
        if(privateController(s.interfaceUrl)){omadaError="OMADA_VIA_BRIDGE";throw new Error("OMADA_VIA_BRIDGE");}
        omadaFound=await omadaCheck({url:s.interfaceUrl,omadacId:s.omadacId,clientId:connection.secrets.clientId,clientSecret:connection.secrets.clientSecret,siteName:s.siteName,profile:s.profile}).catch((e:unknown)=>{omadaError=e instanceof Error?e.message:"OMADA_FAILED";throw e;});
      } else if(providerKey==="viva") {
        if(!await testVivaCredentials(connection))throw new Error("VIVA_TEST_FAILED");
      } else if(providerKey==="googlePlaces") {
        if(!connection.secrets.apiKey)throw new Error("MISSING_KEY");
        await recordGoogleCalls(user.ownerId,1);
        const r=await googleSearch(connection.secrets.apiKey,["restaurant"],1,{lat:37.0405,lon:25.2555},1);
        if(!r.ok)throw new Error("GOOGLE_TEST_FAILED");
      } else if(providerKey==="whatsapp") {
        if(!await testWhatsAppCredentials(connection))throw new Error("WHATSAPP_TEST_FAILED");
      }
      success=true;
    } catch { success=false; }
    await db().query("UPDATE provider_connections SET last_test_at=$1,last_test_result=$2,status=$3 WHERE owner_id=$4 AND provider_key=$5",[Date.now(),success?"passed":"failed",success?"verified":"configured",user.ownerId,providerKey]);
    await db().query("INSERT INTO provider_connection_audit(owner_id,provider_key,actor_id,action,created_at) VALUES($1,$2,$3,$4,$5)",[user.ownerId,providerKey,String(user.id),success?"test_passed":"test_failed",Date.now()]);
    return Response.json({ok:success,status:success?"verified":"failed",...(providerKey==="omada"?{detail:success?omadaFound:{error:omadaError}}:{})},{status:success?200:502});
  } catch(error) {
    return Response.json({ok:false,error:error instanceof z.ZodError?"INVALID_INPUT":"TEST_FAILED"},{status:400});
  }
}

export const PUT = audited("provider_connection", handlePUT);

export const POST = audited("provider_connection", handlePOST);
