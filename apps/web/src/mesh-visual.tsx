import { useEffect, useRef } from 'react';
import { Icon } from './core';

const nodes=[
  {label:'Codex',icon:'code',x:.16,y:.23,color:'#6257bd'},
  {label:'DeepSeek',icon:'spark',x:.82,y:.25,color:'#167894'},
  {label:'Hermes',icon:'bolt',x:.15,y:.69,color:'#187f68'},
  {label:'ZCode',icon:'terminal',x:.82,y:.70,color:'#8e529b'},
  {label:'统一任务看板',icon:'board',x:.5,y:.89,color:'#4c6eb3'},
];
const center={x:.5,y:.47};

export function BrandMark(){
  return <img className="brand-mark" src="/assets/agentmesh-mark.png" alt="" width={38} height={38}/>;
}

export function MeshVisual(){
  const canvas=useRef<HTMLCanvasElement>(null);
  useEffect(()=>{
    const surface=canvas.current;
    const ctx=surface?.getContext('2d');
    if(!surface||!ctx) return;
    const reduce=matchMedia('(prefers-reduced-motion: reduce)');
    let width=1,height=1,frame=0;
    const render=(time:number)=>{
      ctx.clearRect(0,0,width,height);
      const x=center.x*width,y=center.y*height;
      const halo=ctx.createRadialGradient(x,y,10,x,y,Math.min(width,height)*.42);
      halo.addColorStop(0,'#66aef03d'); halo.addColorStop(1,'#66aef000');
      ctx.fillStyle=halo;ctx.fillRect(0,0,width,height);
      for(const ratio of [.22,.34,.46]) {
        ctx.beginPath();ctx.ellipse(x,y,width*ratio,height*ratio*.7,0,0,Math.PI*2);
        ctx.strokeStyle='#4a7aae37';ctx.setLineDash([2,7]);ctx.stroke();
      }
      ctx.setLineDash([]);
      nodes.forEach((node,index)=>{
        const sx=node.x*width,sy=node.y*height;
        const midX=sx===x?x+(index%2?40:-27):(sx+x)/2;
        const midY=sy===y?y:y+(sy-y)*.12;
        const gradient=ctx.createLinearGradient(sx,sy,x,y);
        gradient.addColorStop(0,node.color+'a8');gradient.addColorStop(1,'#4c83bd9e');
        ctx.beginPath();ctx.moveTo(sx,sy);ctx.quadraticCurveTo(midX,midY,x,y);
        ctx.lineWidth=1.35;ctx.strokeStyle=gradient;ctx.stroke();
        for(let pulse=0;pulse<3;pulse++){
          const progress=((reduce.matches ? .40 : time/(3300+index*220))+index*.17+pulse*.32)%1;
          const t=index===4?1-progress:progress;
          const px=(1-t)*(1-t)*sx+2*(1-t)*t*midX+t*t*x;
          const py=(1-t)*(1-t)*sy+2*(1-t)*t*midY+t*t*y;
          ctx.beginPath();ctx.arc(px,py,pulse===0?2.8:1.6,0,2*Math.PI);
          ctx.fillStyle=node.color;ctx.shadowColor=node.color;ctx.shadowBlur=10;ctx.fill();
        }
        ctx.shadowBlur=0;
      });
      ctx.lineWidth=1;
      if(!reduce.matches) frame=requestAnimationFrame(render);
    };
    const resize=()=>{
      const rect=surface.getBoundingClientRect(), density=Math.min(devicePixelRatio||1,2);
      width=Math.max(1,rect.width);height=Math.max(1,rect.height);
      surface.width=width*density;surface.height=height*density;ctx.setTransform(density,0,0,density,0,0);
      cancelAnimationFrame(frame);frame=requestAnimationFrame(render);
    };
    const observer=new ResizeObserver(resize);
    observer.observe(surface);reduce.addEventListener('change',resize);resize();
    return ()=>{observer.disconnect();reduce.removeEventListener('change',resize);cancelAnimationFrame(frame);};
  },[]);
  return <div className="mesh-stage" role="img" aria-label="Codex、DeepSeek、Hermes 和 ZCode 经 AgentMesh 连接到统一任务看板">
    <canvas ref={canvas} aria-hidden="true"/>
    <div className="mesh-hub" aria-hidden="true"><BrandMark/></div>
    {nodes.map(node=><div key={node.label} className={'mesh-node'+(node.icon==='board'?' mesh-board':'')}
      style={{left:node.x*100+'%',top:node.y*100+'%',color:node.color}} aria-hidden="true">
      <Icon name={node.icon}/><span>{node.label}</span>
    </div>)}
  </div>;
}
