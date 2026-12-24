import WebTorrent from './webtorrent.js'
import {Peer,Store} from './peers.js'

const enc=b=>btoa(String.fromCharCode(...b)).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'')
const dec=s=>Uint8Array.from(atob(s.replaceAll('-','+').replaceAll('_','/')),c=>c.charCodeAt(0))
const hex=async data=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',data)),v=>v.toString(16).padStart(2,'0')).join('')
const limit=32*1024**2

// The server only exchanges sealed connection descriptions. The secret is
// passed to the other listener out of band and never appears in a URL.
export async function transfer({file,code,signal,progress,invite,received,catalogId,lookup}){
 const sender=!!file,device=crypto.randomUUID()
 if(sender)code=enc(crypto.getRandomValues(new Uint8Array(32)))
 if(!/^[\w-]{43}$/.test(code))throw Error('Проверь код передачи.')
 const secret=dec(code),id=await hex(secret)
 const key=await crypto.subtle.importKey('raw',secret,'AES-GCM',false,['encrypt','decrypt'])
 async function exchange(action,value){
  const role=action==='received'?'answer':action==='read'?'offer':action==='poll'?'answer':action
  const additionalData=new TextEncoder().encode(role)
  let data
  if(value){
   const iv=crypto.getRandomValues(new Uint8Array(12))
   const box=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData},key,new TextEncoder().encode(JSON.stringify(value)))
   data=enc(new Uint8Array([...iv,...new Uint8Array(box)]))
  }
  const endpoint=location.origin==='https://app9070624694.tgcloud.ai'?'https://pirate-radio-test.pavelpushkin215.chatgpt.site/api/public-peer':'https://radio.bridgecommander.dev/r/signal-v1'
  const r=await fetch(endpoint,{method:'POST',credentials:'omit',referrerPolicy:'no-referrer',headers:{'X-Device':device,'Content-Type':'application/json'},body:JSON.stringify({id,action,data}),
   cache:'no-store',redirect:'error',signal:action==='stop'?AbortSignal.timeout(5000):AbortSignal.any([signal,AbortSignal.timeout(12000)]),keepalive:action==='stop'})
  if(!r.ok)throw Object.assign(Error(r.status===410?'Код истёк или уже использован.':r.status===429?'Слишком много передач. Повтори через пять минут.':'Не удалось связать устройства.'),{status:r.status})
  const result=await r.json()
  if(!result.data)return
  const b=dec(result.data)
  return JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({name:'AES-GCM',iv:b.slice(0,12),additionalData},key,b.slice(12))))
 }
 // A lost poll must not tear down an established direct connection.
 async function request(action,value){
  for(let attempt=0;;attempt++){
   signal.throwIfAborted()
   if(closed)return
   try{return await exchange(action,value)}catch(e){
    if(signal.aborted||attempt>=2||!(e instanceof TypeError||e.name==='TimeoutError'||e.status>=500))throw e
    await new Promise(r=>setTimeout(r,300*(attempt+1)))
   }
  }
 }
 signal.throwIfAborted()
 if(sender&&(!file.size||file.size>limit))throw Error('Для передачи нужна запись до 32 МБ.')
 const client=new WebTorrent({tracker:false,dht:false,lsd:false,webSeeds:false,maxConns:1})
 const opts={private:true,announce:[],store:Store,destroyStoreOnDestroy:true}
 let peer,room=false,closed=false,timeout,networkTimer,linked=false,alternativeTimer,alternative=false,expecting=false,acknowledged=false
 try{
  return await new Promise((resolve,reject)=>{
   const fail=()=>reject(Error(linked?'Соединение прервано. Файл не подтверждён.':'Нет прямого соединения. Проверь доступ к локальной сети на обоих устройствах. VPN может мешать связи.'))
   signal.addEventListener('abort',()=>reject(signal.reason),{once:true})
   client.on('error',()=>{if(!alternative&&!expecting)fail()})
   timeout=setTimeout(()=>reject(Error('Время передачи истекло.')),300000)
   async function connect(t,meta){
    if(closed)return
    peer=new Peer({initiator:sender,trickle:false,iceCompleteTimeout:7000,config:{iceServers:[{urls:'stun:stun.l.google.com:19302'},{urls:'stun:stun.cloudflare.com:3478'}]}})
    // A browser with no usable interface may never emit a first ICE candidate.
    // The five-minute invitation window only starts when a code actually exists.
    const noRoute=()=>reject(Error('Не найден сетевой адрес для прямой передачи. Проверь доступ к локальной сети и попробуй снова.'))
    networkTimer=setTimeout(noRoute,12000)
    peer.id=crypto.randomUUID()
    const canCopy=!sender&&typeof lookup==='function'&&typeof meta.catalogId==='string'&&lookup(meta.catalogId)
    const alternate=async()=>{
     if(!canCopy||alternative||closed||linked)return
     alternative=true;clearTimeout(timeout);timeout=setTimeout(fail,55000)
     progress('Прямой связи нет. Проверяю копию в открытом каталоге…')
     try{
      const bytes=await canCopy(signal)
      if(closed||signal.aborted)return
      if(bytes.byteLength!==meta.size||await hex(bytes)!==meta.digest)throw Error('Копия отличается от исходной записи. Файл не сохранён.')
      signal.throwIfAborted()
      if(closed)return
      await received(bytes,meta.name,meta.catalogId)
      await request('received',{received:meta.digest,via:'catalog'}).catch(()=>{})
      resolve('catalog')
     }catch(e){reject(e)}
    }
    peer.on('error',()=>{
     if(closed||alternative||sender&&(linked||expecting))return
     if(canCopy&&acknowledged&&!linked){void alternate();return}
     fail()
    })
    peer.once('connect',()=>{
     if(closed||alternative)return
     clearTimeout(alternativeTimer);linked=true;clearTimeout(timeout);timeout=setTimeout(fail,300000)
     progress('Передача напрямую…')
     if(sender){
      let uploaded=0,last=-1
      t.on('upload',n=>{
       uploaded+=n
       const percent=Math.min(100,Math.floor(100*uploaded/meta.size))
       if(!closed&&percent!==last){last=percent;progress(percent===100?'Жду подтверждение сохранения…':'Отправлено '+percent+'%')}
      })
     }
     if(!t.addPeer(peer))fail()
    })
    peer.once('signal',desc=>{
     clearTimeout(networkTimer)
     if(closed)return
     if(!/^a=candidate:/m.test(desc.sdp??'')){noRoute();return}
     void (async()=>{
      if(sender){
       await exchange('offer',{...meta,sdp:desc.sdp})
       room=true
       if(closed){await exchange('stop');return}
       clearTimeout(timeout);timeout=setTimeout(()=>reject(Error('Время действия кода истекло.')),300000)
       const issuedAt=Date.now()
       invite(code)
       progress('Жду второе устройство. Код действует 5 минут.')
       while(!closed){
        await new Promise(r=>setTimeout(r,Date.now()-issuedAt<15000?750:1800))
        if(closed)return
        const answer=await request('poll')
        if(answer&&!closed){
         if(answer.received===meta.digest){resolve(answer.via);return}
         expecting=!!(catalogId&&answer.supportsCopy)
         progress('Устанавливаю прямое соединение…')
         peer.signal({type:'answer',sdp:answer.sdp})
         clearTimeout(timeout);timeout=setTimeout(fail,expecting?72000:45000)
         while(!closed){
          await new Promise(r=>setTimeout(r,2000))
          if(closed)return
          const ack=await request('poll')
          if(ack?.received===meta.digest){resolve(ack.via);return}
         }
         return
        }
       }
      }else {
       await exchange('answer',{sdp:desc.sdp,supportsCopy:!!canCopy})
       if(closed)return
       acknowledged=true
       if(canCopy&&!linked)alternativeTimer=setTimeout(alternate,6800)
       if(!closed&&!linked)progress('Устанавливаю прямое соединение…')
      }
     })().catch(reject)
    })
    if(!sender)peer.signal({type:'offer',sdp:meta.sdp})
   }
   async function start(){
    if(sender){
     const digest=await hex(await file.arrayBuffer())
     if(closed)return
     client.seed(new File([file],'audio.bin'),opts,t=>connect(t,{hash:t.infoHash,size:file.size,digest,catalogId,name:file.name.slice(0,180)}).catch(reject))
    }else{
     const meta=await request('read')
     if(closed)return
     if(!meta||!/^[a-f0-9]{40}$/.test(meta.hash)||!/^[a-f0-9]{64}$/.test(meta.digest)||typeof meta.name!=='string'||meta.name.length>180||!Number.isInteger(meta.size)||meta.size<1||meta.size>limit)throw Error('Некорректная передача.')
     clearTimeout(timeout);timeout=setTimeout(fail,45000)
     const t=client.add(meta.hash,opts)
     t.once('infoHash',()=>connect(t,meta).catch(reject))
     t.once('metadata',()=>{if(t.length!==meta.size||t.files.length!==1)fail()})
     let last=-1
     t.on('download',()=>{const n=Math.min(99,Math.floor(100*t.progress));if(n!==last&&!closed){last=n;progress('Получено '+n+'%')}})
     t.once('done',()=>{void (async()=>{
      progress('Проверяю файл…')
      const bytes=await t.files[0].arrayBuffer()
      if(bytes.byteLength!==meta.size||await hex(bytes)!==meta.digest)throw Error('Файл не прошёл проверку.')
      signal.throwIfAborted()
      await received(bytes,meta.name)
      await request('received',{received:meta.digest}).catch(()=>{})
      resolve()
     })().catch(reject)})
    }
   }
   start().catch(reject)
  })
 }finally{
  closed=true;clearTimeout(alternativeTimer);clearTimeout(timeout);clearTimeout(networkTimer)
  if(room)void exchange('stop').catch(()=>{})
  client.destroy();if(peer&&!peer.destroyed)peer.destroy()
 }
}
