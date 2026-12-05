'use strict';
// The display samples AnalyserNodes independently of packet decoding, at 20 fps.
class SpectrumDisplay {
  constructor(inputCanvas,outputCanvas,inputStatus,outputStatus) {
    this.plots=[{canvas:inputCanvas,status:inputStatus,key:'input',color:'#4ed4c5'},
      {canvas:outputCanvas,status:outputStatus,key:'output',color:'#ffbd69'}];
    for(const plot of this.plots)plot.ctx=plot.canvas.getContext?.('2d');
    this.frame=null;this.source=null;this.last=-Infinity;
    this.setSource(null);
  }
  setSource(source) {
    if(this.frame!==null)cancelAnimationFrame(this.frame);
    this.frame=null;this.source=source;this.last=-Infinity;
    for(const plot of this.plots) {
      plot.analyser=source?.[plot.key]??null;
      plot.bins=plot.analyser?new Float32Array(plot.analyser.frequencyBinCount):null;
      if(plot.bins)plot.bins.fill(-Infinity);
      plot.filtered=plot.key==='input'?source?.filtered:null;
      plot.filteredBins=plot.filtered?new Float32Array(plot.filtered.frequencyBinCount):null;
    }
    this.draw();
    if(source&&this.plots.some(plot=>plot.ctx&&plot.analyser))this.frame=requestAnimationFrame(time=>this.tick(time));
  }
  tick(time) {
    if(!this.source)return;
    if(!document.hidden&&time-this.last>=50){this.last=time;this.draw();}
    this.frame=requestAnimationFrame(next=>this.tick(next));
  }
  draw() {
    const sampleRate=this.source?.context.sampleRate??48000;
    // Use one frequency scale for comparing the two directions.
    const maximum=Math.min(24000,sampleRate/2);
    for(const plot of this.plots) {
      const {canvas,ctx,analyser,bins,status,key,color}=plot;
      const active=analyser&&this.source.context.state==='running';
      if(active)analyser.getFloatFrequencyData(bins);else bins?.fill(-Infinity);
      const limit=key==='input'?Math.min(maximum,(this.source?.inputRate??sampleRate)/2):maximum;
      let peak=-Infinity,peakIndex=0;
      if(active)for(let i=1;i<bins.length&&i*sampleRate/analyser.fftSize<=limit;i++) {
        if(bins[i]>peak){peak=bins[i];peakIndex=i;}
      }
      status.textContent=!analyser?(key==='input'?'输入未开启':'输出未开启'):
        !active?'音频已暂停':peak<-90?'静默 / 低于 −90 dBFS':
        '峰值 '+(peakIndex*sampleRate/analyser.fftSize/1000).toFixed(2)+' kHz · '+peak.toFixed(1)+' dBFS';
      if(!ctx)continue;
      const width=Math.max(240,canvas.getBoundingClientRect().width||360),height=180;
      const scale=Math.min(2,window.devicePixelRatio||1);
      if(canvas.width!==Math.round(width*scale)||canvas.height!==Math.round(height*scale)) {
        canvas.width=Math.round(width*scale);canvas.height=Math.round(height*scale);
      }
      ctx.setTransform(scale,0,0,scale,0,0);
      ctx.fillStyle='#10252d';ctx.fillRect(0,0,width,height);
      const left=38,top=20,w=width-left-12,h=height-top-28;
      ctx.font='11px system-ui';ctx.lineWidth=1;
      for(let db=-100;db<=0;db+=20) {
        const y=top-db/100*h;
        ctx.strokeStyle='#30454d';ctx.beginPath();ctx.moveTo(left,y);ctx.lineTo(left+w,y);ctx.stroke();
        ctx.fillStyle='#b7cbd0';ctx.textAlign='right';ctx.fillText(String(db),left-6,y+4);
      }
      const step=maximum>12000?5000:2000;
      for(let hz=0;hz<maximum;hz+=step) {
        const x=left+hz/maximum*w;
        ctx.strokeStyle='#30454d';ctx.beginPath();ctx.moveTo(x,top);ctx.lineTo(x,top+h);ctx.stroke();
        ctx.fillStyle='#b7cbd0';ctx.textAlign='center';ctx.fillText(String(hz/1000),x,top+h+17);
      }
      ctx.textAlign='left';ctx.fillText('dBFS',left,12);
      ctx.textAlign='right';ctx.fillText('0–'+(maximum/1000).toFixed(1)+' kHz',left+w,12);
      if(!active)continue;
      this.trace(ctx,bins,analyser,sampleRate,maximum,limit,left,top,w,h,color);
      if(plot.filtered) {
        plot.filtered.getFloatFrequencyData(plot.filteredBins);
        this.trace(ctx,plot.filteredBins,plot.filtered,sampleRate,maximum,limit,left,top,w,h,'#b6a0ff');
      }
    }
  }
  trace(ctx,bins,analyser,sampleRate,maximum,limit,left,top,w,h,color) {
      // Peak aggregation preserves narrow carriers when many FFT bins share a pixel.
      const columns=Math.floor(w),end=Math.min(bins.length,Math.floor(limit*analyser.fftSize/sampleRate)+1);
      ctx.beginPath();
      for(let x=0;x<=columns;x++) {
        const first=Math.floor(x/columns*maximum*analyser.fftSize/sampleRate);
        const last=Math.min(end,Math.max(first+1,Math.floor((x+1)/columns*maximum*analyser.fftSize/sampleRate)));
        let db=-100;for(let i=first;i<last;i++)if(Number.isFinite(bins[i]))db=Math.max(db,bins[i]);
        const y=top+Math.min(100,Math.max(0,-db))/100*h;
        if(x===0)ctx.moveTo(left,y);else ctx.lineTo(left+x,y);
      }
      ctx.strokeStyle=color;ctx.lineWidth=1.5;ctx.stroke();
  }
}
