import { NextResponse } from 'next/server';
import { requireRemoteActor } from '@/lib/remote-duels';
import { requireWebAccess } from '@/lib/web-access';
import { readJsonBody } from '@/lib/bug-reports/read-body';
import { feedbackJson,feedbackOrigin,feedbackService,validFeedbackIndex } from '@/lib/vision-feedback';
/** Discord Activity (DuelCam) sessions never share camera samples. */
const discordBlocked=()=>feedbackJson({error:'not_available_in_discord'},403);
export const runtime='nodejs';
export const dynamic='force-dynamic';
export async function GET() {
  const actor=await requireRemoteActor();if(!actor.ok)return actor.response;
  // DuelCam never collects: the same shape as a website answer with collection off.
  if(actor.source==='discord_activity')return NextResponse.json({enabled:false,askedAt:null,collectionEnabled:false},{headers:{'cache-control':'private, no-store'}});
  return feedbackJson(feedbackService().preference(actor.userId));
}
export async function PATCH(request:Request) {
  const actor=await requireWebAccess();if(!actor.ok)return actor.response;
  if(actor.source==='discord_activity')return discordBlocked();
  if(!feedbackOrigin(request))return feedbackJson({error:'invalid_origin'},403);
  const input=await readJsonBody(request,1024);if(!input.ok)return input.response;
  const value=input.value;
  // A user who lost Remote Duels access can still turn sharing off. Everything else needs that access.
  if(value&&typeof value==='object'&&Object.keys(value).length===1&&'enabled'in value&&value.enabled===false)return feedbackJson(feedbackService().setPreference(actor.userId,false));
  const remote=await requireRemoteActor();if(!remote.ok)return remote.response;
  if(value && typeof value==='object' && Object.keys(value).length===1 && 'asked' in value && value.asked===true)return feedbackJson(feedbackService().markAsked(actor.userId));
  if(!value||typeof value!=='object'||Object.keys(value).length!==1||!('enabled'in value)||typeof value.enabled!=='boolean')return feedbackJson({error:'invalid_request'},400);
  return feedbackJson(feedbackService().setPreference(actor.userId,value.enabled));
}
/** A user who lost Remote Duels access can still delete their own samples. */
export async function DELETE(request:Request) {
  const actor=await requireWebAccess();if(!actor.ok)return actor.response;
  if(!feedbackOrigin(request))return feedbackJson({error:'invalid_origin'},403);
  return feedbackJson({deleted:feedbackService().deleteForUser(actor.userId)});
}
export async function POST(request:Request) {
  const actor=await requireRemoteActor();if(!actor.ok)return actor.response;
  if(actor.source==='discord_activity')return discordBlocked();
  if(!feedbackOrigin(request))return feedbackJson({error:'invalid_origin'},403);
  const service=feedbackService(),pref=service.preference(actor.userId);
  if(!pref.collectionEnabled)return feedbackJson({error:'collection_disabled'},404);
  if(!pref.enabled)return feedbackJson({error:'consent_required'},403);
  const input=await readJsonBody(request,96*1024);if(!input.ok)return input.response;
  if(!await validFeedbackIndex(input.value))return feedbackJson({error:'index_mismatch'},400);
  try {return feedbackJson(await service.record(actor.userId,input.value),201);}
  catch(error){const code=error instanceof Error?error.message:'';
    const status=code==='rate_limited'?429:code==='storage_limit'?507:code==='consent_required'?403:code==='collection_disabled'?404:code==='invalid_sample'?400:503;
    return feedbackJson({error:status===503?'feedback_unavailable':code},status);
  }
}
