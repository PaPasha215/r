'use strict';
importScripts('./sound-v1.js?v=142');
self.onmessage = ({data}) => {
  try {
    const report = self.PirateSound.analyze(data.samples, data.rate);
    const matches=[];
    for(const entry of data.known){
      if(Math.abs(entry.duration-report.duration)>3)continue;
      const score=self.PirateSound.compare(entry.fp,report.fingerprint);
      if(score!==null && score>=0.7)matches.push({id:entry.id,score});
    }
    self.postMessage({...report,matches:matches.sort((a,b)=>b.score-a.score).slice(0,5)});
  } catch {self.postMessage({error:true})}
};
