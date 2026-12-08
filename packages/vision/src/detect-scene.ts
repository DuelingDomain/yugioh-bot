import type { ScenePixelSource } from './scene-pixels';
import type { SceneRefiner } from './scene-refiner';
import { detect, refinedCorners, findSidewaysCard, frameArea, SIDEWAYS_CHECK_BELOW } from './detector/run';
import { CARD_DETECTOR } from './detector/spec';
import { isCovered } from './board';
import type { ModelSession } from './runtime';
import type { TensorCtor } from './embed';
import type { RGBAImage } from './pixels';
import { cropRGBA } from './pixels';
import { validateOptions } from './options';
import type { DetectedQuad, DetectOptions, GameProfile, Point, FractionalBox } from './types';
import { boundsOf } from './geometry';
import { darkShare, shadowLift } from './preclean';
/** Low-score outlines over a known card stay down to this score (hysteresis); they never start a new card. */
export const KEEP_MIN_CONFIDENCE=.25;
/** A frame with this much dark region (or dim overall) also runs the shadow-lifted pass for known cards. */
export const SHADOW_PASS_SHARE=.15;
/** Weak face-up outlines checked for a sideways card in one scene (each costs one detector run on a small crop). */
const SIDEWAYS_PER_SCENE=2;
let shadowPasses=0;
/** Profile only: number of shadow-lifted detector passes in the last detectScene(). */
export const lastShadowPasses=()=>shadowPasses;
const overlap=(a:Point[],b:Point[])=>{const p=boundsOf(a),q=boundsOf(b);return Math.max(0,Math.min(p.x+p.w,q.x+q.w)-Math.max(p.x,q.x))*Math.max(0,Math.min(p.y+p.h,q.y+q.h)-Math.max(p.y,q.y))/Math.max(1e-9,Math.min(p.w*p.h,q.w*q.h));};
/** Detector only: no index, embedding session or learned-reference requests. */
export async function detectScene(frame:RGBAImage,profile:GameProfile,detector:ModelSession,Tensor:TensorCtor,opts:DetectOptions={},refiner?:SceneRefiner,pixels?:ScenePixelSource):Promise<DetectedQuad[]> {
    if(frame.width<3 || frame.height<3 || frame.width*frame.height>16_000_000 || frame.data.length!==frame.width*frame.height*4) throw new Error('Invalid frame');
    validateOptions({region:opts.region});
    shadowPasses=0;
    if(opts.zoom){
      const {width,height}=frame;
      const cards=await detect(detector,Tensor,frame,CARD_DETECTOR.cropLongSide,CARD_DETECTOR.minScore,true);
      return cards.filter(c=>c.kind==='face-down'&&c.conf>=.4&&c.pts.every(([x,y])=>x>2&&y>2&&x<width-2&&y<height-2))
        .map(c=>({quad:c.pts.map(([x,y])=>({x:x/width,y:y/height})),kind:c.kind,confidence:c.conf,partial:false}));
    }
    const keep=(opts.keep??[]).filter(q=>q.length===4&&q.every(p=>Number.isFinite(p.x)&&Number.isFinite(p.y)));
    const piles=(opts.piles??[]).filter(q=>q.length===4&&q.every(p=>Number.isFinite(p.x)&&Number.isFinite(p.y)));
    const cells=(opts.cells??[]).filter(q=>q.length===4&&q.every(p=>Number.isFinite(p.x)&&Number.isFinite(p.y)));
    const width=pixels?.width??frame.width,height=pixels?.height??frame.height;
    refiner?.begin(width,height);
    const qualifies=(c:DetectedQuad)=>c.confidence>=CARD_DETECTOR.minConfidence||
      c.confidence>=KEEP_MIN_CONFIDENCE&&keep.some(q=>overlap(c.quad,q)>0)||
      piles.some(q=>overlap(c.quad,q)>0)||c.kind==='face-down'&&cells.some(q=>overlap(c.quad,q)>0);
    const rescueSize=(w:number,h:number)=>Math.ceil(Math.max(448,Math.max(w,h)*Math.max(.5,960/Math.max(width,height))));
    const pass=async(source:RGBAImage,region=opts.region,lift=false)=>{
      const x=region?Math.floor(region.x*width):0,y=region?Math.floor(region.y*height):0;
      const w=region?Math.min(width-x,Math.max(3,Math.ceil(region.w*width))):width,h=region?Math.min(height-y,Math.max(3,Math.ceil(region.h*height))):height;
      // Rescue crops retain the full-pass scale, with a half-native floor even on 4K frames.
      const longSide=region?(lift?rescueSize(w,h):448):profile.detector.longSide;
      let input=region?(pixels?.sample(region,longSide)??cropRGBA(source,x,y,w,h)):source;
      if(lift)input=shadowLift(input);
      const sx=w/input.width,sy=h/input.height;
      const cards=(await detect(detector,Tensor,input,longSide,CARD_DETECTOR.minScore,!!region)).map(card=>({...card,cx:card.cx*sx+x,cy:card.cy*sy+y,w:card.w*(sx+sy)/2,h:card.h*(sx+sy)/2,pts:card.pts.map(([px,py])=>[px*sx+x,py*sy+y] as [number,number])}));
      return cards.map(card=>{
        // Rejected decode-floor boxes still contribute to the covered guard, without edge fitting.
        const raw={quad:card.pts.map(([x,y])=>({x:x/width,y:y/height})),kind:card.kind,confidence:card.conf,partial:false};
        // Use the entire possible edge-search footprint here. Exact overlap admission follows the fit.
        const radius=Math.hypot(card.w,card.h)/2+Math.max(card.w,card.h)*.2+3;
        const search={...raw,quad:[{x:(card.cx-radius)/width,y:(card.cy-radius)/height},{x:(card.cx+radius)/width,y:(card.cy-radius)/height},{x:(card.cx+radius)/width,y:(card.cy+radius)/height},{x:(card.cx-radius)/width,y:(card.cy+radius)/height}]};
        const quad=qualifies(search)?(refiner?.refine(card,source,pixels?(c)=>pixels.refine(c):undefined)??(pixels?pixels.refine(card):refinedCorners(card,source))):card.pts.map(([x,y])=>({x,y}));return {quad:quad.map(p=>({x:p.x/width,y:p.y/height})),kind:card.kind,confidence:card.conf,partial:quad.some(p=>p.x<0 || p.y<0 || p.x>width || p.y>height)||!!region&&card.pts.some(([px,py])=>x>0&&px<=x+2||y>0&&py<=y+2||x+w<width&&px>=x+w-2||y+h<height&&py>=y+h-2)} as DetectedQuad;}).filter(c=>c.quad.length===4);
    };
    const quads=await pass(frame);
    const known=(c:DetectedQuad)=>keep.some(q=>overlap(c.quad,q)>=.6),inPile=(c:DetectedQuad)=>piles.some(q=>overlap(c.quad,q)>=.6),inCell=(c:DetectedQuad)=>c.kind==='face-down'&&cells.some(q=>overlap(c.quad,q)>=.6);
    // Hysteresis: a card already on the field keeps a weaker outline (a shadow lowers the score).
    // A Deck/Extra cell returns every decoded outline (score >= minScore) flagged `pile`: the
    // watcher uses it from CARD_DETECTOR.pileMinConfidence and shows the best score in the Debug line.
    // A face-down outline in a calibrated field cell is returned from the decode floor, flagged `cell`: light
    // (white) sleeves on a dark mat score .3-.45, below minConfidence (the model trained on digital backs).
    const result=quads.flatMap(c=>c.confidence>=CARD_DETECTOR.minConfidence?[c]:c.confidence>=KEEP_MIN_CONFIDENCE&&known(c)?[Object.assign(c,{kept:true})]:inPile(c)?[Object.assign(c,{kept:true,pile:true})]:inCell(c)?[Object.assign(c,{cell:true})]:[]),scene=[...quads];
    // A card in Defense Position lies sideways, and the model scores it low with a wrong box: a weak face-up outline is checked
    // in a view turned a quarter, and replaced by the card found there. The refiner remembers each look (same box: no new run
    // until SIDEWAYS_RECHECK_MS), and a scene runs at most `SIDEWAYS_PER_SCENE` looks, new outlines before old ones.
    // A targeted pass over changed zones (`turned`) needs the same check: a card just turned to Defense lies in the crop.
    if(!opts.region||opts.turned){
      const memory=refiner?.turned;
      const apply=(i:number,found?:{quad:Point[];confidence:number})=>{
        if(!found)return;
        const c=result[i],turned={...c,quad:found.quad,confidence:found.confidence,partial:found.quad.some(p=>p.x<0||p.y<0||p.x>1||p.y>1)};
        const at=scene.indexOf(c);if(at>=0)scene[at]=turned;result[i]=turned;
      };
      const due:{i:number;weak:DetectedQuad;at:number}[]=[];
      result.forEach((c,i)=>{
        if(c.kind!=='face-up'||c.confidence>=SIDEWAYS_CHECK_BELOW||(c as {pile?:boolean}).pile||opts.region&&c.partial)return;
        const seen=memory?.find(c.quad,c.confidence);
        if(seen)apply(i,seen.found);
        if(!seen||!memory!.fresh(seen))due.push({i,weak:c,at:seen?.at??-1});
      });
      for(const {i,weak} of due.sort((a,b)=>a.at-b.at).slice(0,SIDEWAYS_PER_SCENE)){
        const b=boundsOf(weak.quad.map(p=>({x:p.x*width,y:p.y*height})));
        const area=pixels?{width,height,sample:(x:number,y:number,w:number,h:number)=>pixels.sample({x:x/width,y:y/height,w:w/width,h:h/height},448)}:frameArea(frame);
        const card=await findSidewaysCard(detector,Tensor,area,{cx:b.x+b.w/2,cy:b.y+b.h/2,w:Math.min(b.w,b.h),h:Math.max(b.w,b.h)},weak.confidence);
        const found=card?{quad:card.pts.map(([x,y])=>({x:x/width,y:y/height})),confidence:card.conf}:undefined;
        memory?.set(weak.quad,weak.confidence,found);
        // A stale look that finds nothing now drops its earlier replacement.
        if(!found&&result[i]!==weak){const at=scene.indexOf(result[i]);if(at>=0)scene[at]=weak;result[i]=weak;}
        apply(i,found);
      }
    }
    // A big dark region (a player's shadow, or a shadow from above): one more pass on the
    // shadow-lifted frame, only for known cards that the normal pass lost.
    const lost=(opts.shadowKeep??keep).filter(q=>q.length===4&&q.every(p=>Number.isFinite(p.x)&&Number.isFinite(p.y))&&!result.some(c=>overlap(c.quad,q)>=.6));
    if(opts.shadowPass!==false&&lost.length&&darkShare(frame)>=SHADOW_PASS_SHARE){
      const regionFor=(boxes:ReturnType<typeof boundsOf>[]):FractionalBox=>{
        const x=Math.max(0,Math.min(...boxes.map(b=>b.x-b.w*.2))-.02),y=Math.max(0,Math.min(...boxes.map(b=>b.y-b.h*.2))-.02);
        const right=Math.min(1,Math.max(...boxes.map(b=>b.x+b.w*1.2))+.02),bottom=Math.min(1,Math.max(...boxes.map(b=>b.y+b.h*1.2))+.02);
        return {x,y,w:right-x,h:bottom-y};
      };
      const boxes=lost.map(boundsOf),combined=regionFor(boxes),individual=boxes.map(b=>regionFor([b])).filter(r=>r.w>0&&r.h>0);
      // Compare padded detector pixels, rather than the number of crops. A wide, shallow union can still be cheaper.
      const cost=(r:FractionalBox)=>{
        const w=Math.min(width-Math.floor(r.x*width),Math.max(3,Math.ceil(r.w*width))),h=Math.min(height-Math.floor(r.y*height),Math.max(3,Math.ceil(r.h*height))),scale=rescueSize(w,h)/Math.max(w,h);
        return Math.ceil(w*scale/32)*Math.ceil(h*scale/32)*1024;
      };
      const regions=combined.w<=0||combined.h<=0?individual:individual.reduce((sum,r)=>sum+cost(r),0)<cost(combined)?individual:[combined];
      const lifted:DetectedQuad[]=[];
      for(const region of regions){shadowPasses++;lifted.push(...await pass(frame,region,true));}
      for(const c of lifted)if(c.confidence>=KEEP_MIN_CONFIDENCE&&lost.some(q=>overlap(c.quad,q)>=.6)&&!result.some(r=>overlap(r.quad,c.quad)>=.5)){const held=Object.assign(c,{kept:true});result.push(held);scene.push(held);}
    }
    return result.map(c=>({...c,covered:isCovered(c,scene)})).sort((a,b)=>{const ay=Math.min(...a.quad.map(p=>p.y)),by=Math.min(...b.quad.map(p=>p.y));return Math.abs(ay-by)>.04?ay-by:Math.min(...a.quad.map(p=>p.x))-Math.min(...b.quad.map(p=>p.x));});
}
