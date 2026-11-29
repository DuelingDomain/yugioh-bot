import { refinedCorners } from './detector/run';
import type { DetectedCard } from './detector/detector';
import { cropRGBA, type RGBAImage } from './pixels';
import type { Point } from './types';
import { boundsOf } from './geometry';
type Entry={card:DetectedCard;quad:Point[];fittedAt:number;pixels?:RGBAImage};
const samePixels=(a?:RGBAImage,b?:RGBAImage)=>{
  if(!a?.data.length||a.width!==b?.width||a.height!==b?.height)return false;
  let error=0;for(let i=0;i<a.data.length;i++)if(i%4!==3)error+=(a.data[i]-b.data[i])**2;
  return error/(a.data.length/4*3)<=25; // Five RGB levels RMS admits camera noise, not changed edges.
};
/** A weak outline is looked at again for a sideways card after this long (ms); one that moved is looked at at once. */
export const SIDEWAYS_RECHECK_MS=5000;
const SIDEWAYS_SCORE_SHIFT=.1;
type Turned={quad:Point[];confidence:number;at:number;found?:{quad:Point[];confidence:number}};
const share=(a:Point[],b:Point[])=>{const p=boundsOf(a),q=boundsOf(b);return Math.max(0,Math.min(p.x+p.w,q.x+q.w)-Math.max(p.x,q.x))*Math.max(0,Math.min(p.y+p.h,q.y+q.h)-Math.max(p.y,q.y))/Math.max(1e-9,Math.max(p.w*p.h,q.w*q.h));};
/** What the sideways check (detect-scene.ts) found for each weak outline, so a card at rest costs one run, not one a pass. */
export class SidewaysMemory {
  private entries:Turned[]=[];
  constructor(private now=()=>performance.now()) {}
  clear() {this.entries=[];}
  private match(quad:Point[]) {return this.entries.find(e=>share(e.quad,quad)>=.8);}
  /** The look at an outline in the same place (nearly the same box) and score; a score that moved by more than .1 is another card there, so no look. */
  find(quad:Point[],confidence:number):Turned|undefined {const e=this.match(quad);return e&&Math.abs(e.confidence-confidence)<=SIDEWAYS_SCORE_SHIFT?e:undefined;}
  fresh(entry:Turned) {return this.now()-entry.at<SIDEWAYS_RECHECK_MS;}
  set(quad:Point[],confidence:number,found?:Turned['found']) {
    const at=this.now(),old=this.match(quad);
    this.entries=this.entries.filter(e=>e!==old&&at-e.at<3*SIDEWAYS_RECHECK_MS);
    this.entries.push({quad,confidence,at,found});
  }
}
/** One worker's last pass only. Refit stationary edges every 1.5 s; keep the accepted quad through native-pixel jitter. */
export class SceneRefiner {
  private previous:Entry[]=[];
  private current:Entry[]=[];
  private size='';
  private width=0;
  private height=0;
  readonly turned:SidewaysMemory;
  constructor(private fit=refinedCorners,private now=()=>performance.now()) {this.turned=new SidewaysMemory(now);}
  begin(width:number,height:number) {
    const size=`${width}x${height}`;
    if(size!==this.size)this.turned.clear();
    this.previous=size===this.size?this.current:[];
    this.current=[];this.size=size;this.width=width;this.height=height;
  }
  private sample(quad:Point[],image:RGBAImage) {
    if(quad.length!==4)return;
    const b=boundsOf(quad.map(p=>({x:p.x*image.width/this.width,y:p.y*image.height/this.height})));
    // Keep edges and a halo, not just interior samples: a plain sleeve can move at its boundary alone.
    return cropRGBA(image,Math.floor(b.x-b.w*.2),Math.floor(b.y-b.h*.2),Math.ceil(b.w*1.4)+1,Math.ceil(b.h*1.4)+1);
  }
  refine(card:DetectedCard,image:RGBAImage,fit=this.fit):Point[] {
    const index=this.previous.findIndex(e=>e.card.kind===card.kind&&e.card.pts.every(([x,y],i)=>Math.hypot(x-card.pts[i][0],y-card.pts[i][1])<2));
    const cached=index<0?undefined:this.previous.splice(index,1)[0];
    const at=this.now();
    let entry:Entry;
    if(cached&&at-cached.fittedAt<1500)entry=cached;
    else {
      const quad=fit(card,image);
      // Compare with the accepted quad, so ignored jitter cannot accumulate into drift.
      // Keep its detector box anchor too; a genuinely moved box must still refit.
      // Noise can also make the edge search jump to a neighbouring printed line.
      // A larger jump needs changed pixels at the accepted quad, sampled from the full detector image.
      entry=cached&&quad.length===4&&cached.quad.length===4&&(
        quad.every((p,i)=>Math.hypot(p.x-cached.quad[i].x,p.y-cached.quad[i].y)<=3)||samePixels(cached.pixels,this.sample(cached.quad,image)))
        ?{...cached,fittedAt:at}:{card,quad,fittedAt:at,pixels:this.sample(quad,image)};
    }
    this.current.push(entry);
    return entry.quad;
  }
}
