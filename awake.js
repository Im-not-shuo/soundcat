'use strict';
// Screen locks prevent automatic sleep only while this page is visible.
class ScreenAwake {
  constructor({onChange=()=>{},page=document,device=navigator,secure=window.isSecureContext}={}) {
    Object.assign(this,{onChange,page,device,secure});
    this.active=false;this.lock=null;this.pending=null;this.generation=0;this.state='idle';
  }
  visible(){return this.page.visibilityState!=='hidden';}
  report(state){this.state=state;this.onChange(state);}
  release(){const lock=this.lock;this.lock=null;if(lock)Promise.resolve(lock.release()).catch(()=>{});}
  setActive(active){
    if(this.active===active)return;
    this.active=active;this.generation++;
    if(!active){this.release();this.report('idle');return;}
    this.request();
  }
  visibilityChanged(){
    this.generation++;
    if(!this.visible()){this.release();this.report(this.active?'hidden':'idle');}
    else this.request();
  }
  request(){
    if(!this.active)return;
    if(!this.visible()){this.report('hidden');return;}
    if(!this.secure||!this.device.wakeLock?.request){this.report('unsupported');return;}
    if(this.lock&&!this.lock.released){this.report('held');return;}
    if(this.pending)return this.pending;
    const generation=this.generation;this.report('requesting');
    const job=(async()=>{
      try {
        const lock=await this.device.wakeLock.request('screen');
        // A permission reply can arrive after Stop, navigation, or a new task.
        if(generation!==this.generation||!this.active||!this.visible()){await lock.release();return;}
        this.lock=lock;
        lock.addEventListener('release',()=>{
          if(this.lock!==lock)return;
          this.lock=null;this.report(!this.active?'idle':this.visible()?'unavailable':'hidden');
        });
        this.report(lock.released?'unavailable':'held');
      } catch(error){if(generation===this.generation&&this.active)this.report('unavailable');}
    })();
    this.pending=job;
    job.finally(()=>{
      if(this.pending===job)this.pending=null;
      if(generation!==this.generation&&this.active&&this.visible())this.request();
    });
    return job;
  }
}
