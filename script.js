// [pin, name, type, extra]  m = meter [min,max,unit], w = words, s = switch, n = number
const G={
'Baby and room':[[5,'Cry Detection','w',['Quiet','Crying']],[4,'Motion','w',['No motion','Moving']],[18,'Door','w',['Closed','Open']],[19,'Obstacle Distance','m',[0,400,'cm']],[3,'Sound Level','m',[0,125,'dB']],[2,'Vibration','m',[0,100,'m/s']]],
'Hazards':[[21,'Smoke Level','m',[0,4095,'']],[22,'Kitchen Gas','m',[0,4095,'']],[20,'Chemical Gas','m',[0,4095,'']],[17,'Water','w',['Dry','Detected']]],
'Climate':[[0,'Temperature','m',[-40,125,'°C']],[1,'Humidity','m',[0,100,'%']]],
'Controls':[[10,'Buzzer','s'],[11,'LED','s'],[12,'Monitoring','s'],[13,'Alert Reset','s']],
'System':[[6,'Safety Status','w',['Safe','Warning','Danger']],[7,'Alert Status','w',['None','Alert']],[9,'Emergency','w',['None','Emergency']],[8,'Alert Count','n'],[14,'ESP32 Status','w',['0','1']],[15,'WiFi Signal','m',[0,100,'%']],[16,'Battery','m',[0,100,'%']]]};

const $=id=>document.getElementById(id);
let cfg={server:'blynk.cloud',token:'',sec:3};
try{Object.assign(cfg,JSON.parse(localStorage.getItem('blynkCfg')))}catch(e){}
let d={},live=false,run=0,timer;
const draw=[];

for(const [group,items] of Object.entries(G)){
  const s=document.createElement('section');
  s.innerHTML=`<h2>${group}</h2><div class="tiles"></div>`;
  $('sections').append(s);
  for(const [pin,name,type,x] of items){
    const t=document.createElement('div'),key='v'+pin;
    t.className='tile';
    t.innerHTML=`<span>${name}</span>`+(type==='s'?'<button class="sw" role="switch"></button>':'<b></b>')+(type==='m'?'<div class="bar"><i></i></div>':'');
    s.lastChild.append(t);
    const out=t.querySelector('b,button');
    if(type==='s'){
      out.setAttribute('aria-label',name);
      out.onclick=async()=>{
        const old=d[key],next=Number(old)===1?0:1;
        d[key]=next;render();
        try{await api('update',`&${key}=${next}`)}
        catch(e){d[key]=old;render();$('sub').textContent=name+' pathano gelo na.'}
      };
    }
    draw.push(()=>{
      const v=d[key],has=v!==undefined&&v!=='',n=Number(v);
      if(type==='s'){out.textContent=has?(n===1?'On':'Off'):'–';out.setAttribute('aria-checked',n===1);out.disabled=!live;return}
      out.textContent=!has?'–':type==='w'?(x[n]??v):Math.round(n*10)/10+(x?' '+x[2]:'');
      if(type==='w') t.classList.toggle('hot',has&&n>0&&pin!==14);
      if(type==='m') t.querySelector('i').style.width=has?Math.min(100,Math.max(0,(n-x[0])/(x[1]-x[0])*100))+'%':0;
    });
  }
}

function banner(tone,title,sub){$('banner').className=tone;$('title').textContent=title;$('sub').textContent=sub}

// problem = reason the data is not live; "all safe" is only shown for live data
function render(problem){
  if(problem!==undefined) render.problem=problem;
  const p=render.problem,is=(k,n)=>d[k]!==undefined&&Number(d[k])===n;
  draw.forEach(f=>f());
  document.body.classList.toggle('stale',!!p);
  const note=p?p+' (purono data)':'Updated '+new Date().toLocaleTimeString();
  const warn=[is('v5',1)&&'Baby kadche',is('v17',1)&&'Pani detect hoyeche',(is('v7',1)||is('v6',1))&&'Alert ache'].filter(Boolean);
  if(is('v9',1)||is('v6',2)) banner('danger','Emergency',note);
  else if(warn.length) banner('warn',warn.join(', '),note);
  else if(p) banner('','Live data nei',p);
  else if(is('v6',0)&&is('v7',0)&&is('v9',0)) banner('ok','Shob thik ache',note);
  else banner('','Status data nei',note);
}

async function api(path,query=''){
  const r=await fetch(`https://${cfg.server}/external/api/${path}?token=${encodeURIComponent(cfg.token)}${query}`,{cache:'no-store',signal:AbortSignal.timeout(8000)});
  const text=await r.text();
  if(!r.ok) throw new Error(text||r.status);
  return text?JSON.parse(text):null;
}

async function poll(id){
  try{
    const [data,online]=await Promise.all([api('getAll'),api('isHardwareConnected')]);
    if(id!==run) return;
    d={};for(const k in data) d[k.toLowerCase()]=data[k];
    live=true;render(online?'':'Device offline');
  }catch(e){
    if(id!==run) return;
    live=false;render('Connect hocche na. Internet, token ar server check koro.');
  }
  timer=setTimeout(()=>poll(id),Math.max(2,cfg.sec)*1000);
}

function start(){
  clearTimeout(timer);run++;d={};live=false;
  render(cfg.token?'Connect hocche…':'Settings theke Blynk connect koro.');
  if(cfg.token) poll(run);
}

$('gear').onclick=()=>{$('server').value=cfg.server;$('token').value=cfg.token;$('sec').value=cfg.sec;$('dlg').showModal()};
$('close').onclick=()=>$('dlg').close();
$('go').onclick=()=>{
  cfg={server:$('server').value,token:$('token').value.trim(),sec:Number($('sec').value)||3};
  try{localStorage.setItem('blynkCfg',JSON.stringify(cfg))}catch(e){}
  $('dlg').close();start();
};
start();
