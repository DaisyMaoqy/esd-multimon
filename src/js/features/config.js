/* features/config.js — 配置渲染：链路、从站通道、阈值、保存 */
function renderConfig(){
  $('#gT1').value=config.globalLevels.level1;
  $('#gT2').value=config.globalLevels.level2;
  $('#gT3').value=config.globalLevels.level3;
  const box=$('#linkList'); box.innerHTML='';
  // 旧配置没有创建时间：按数组原顺序（旧→新）补时间戳，避免存量链路顺序被颠倒
  const now=Date.now();
  config.links.forEach((l,i)=>{if(!l.createdAt)l.createdAt=now-(config.links.length-i)*1000});
  // 链路按创建时间倒序展示：最新添加的排在最前；传真实索引保证删除/增删从站不串位
  config.links.slice().sort((a,b)=>b.createdAt-a.createdAt)
    .forEach(l=>box.appendChild(linkBox(l,config.links.indexOf(l))));
}
function linkBox(l,li){
  const d=el('div','link-box');
  const head=el('div','link-head');
  head.innerHTML=`
    <label class="muted">ID</label><input type="text" data-k="linkId" value="${l.linkId}" style="width:56px">
    <label class="muted">IP</label><input type="text" data-k="host" value="${l.host}">
    <label class="muted">端口</label><input type="number" data-k="port" value="${l.port}" style="width:70px">
    <label class="muted">间隔ms</label><input type="number" data-k="interval" value="${l.interval}" style="width:66px">
    <label class="muted">超时ms</label><input type="number" data-k="timeout" value="${l.timeout}" style="width:66px">
    <label class="checkbox"><input type="checkbox" data-k="mock" ${l.mock?'checked':''}>模拟模式</label>
    <button class="btn sm testBtn">测试连接</button>
    <button class="btn sm rmLink">删除链路</button>`;
  d.appendChild(head);
  (l.slaves||[]).forEach((s,si)=>d.appendChild(slaveRow(l,li,s,si)));
  const add=el('button','btn sm addSlave','＋ 添加从站通道');
  d.appendChild(add);
  // 事件
  head.querySelector('.rmLink').onclick=()=>{config.links.splice(li,1);renderConfig()};
  head.querySelector('.testBtn').onclick=()=>{syncLinkFromDom(d,l);api.testConnect(l.host,l.port,l.timeout);hint(`正在测试 ${l.host}:${l.port} …`)};
  add.onclick=()=>{syncLinkFromDom(d,l);l.slaves.push({slave:(l.slaves.length?Math.max(...l.slaves.map(x=>x.slave)):0)+1,deviceId:l.linkId+'-'+((l.slaves.length)+1),label:'新通道',levels:null});renderConfig()};
  d._link=l;
  return d;
}
function slaveRow(l,li,s,si){
  const hasLv=!!(s.levels);
  const r=el('div','slave-row');
  r.innerHTML=`
    <label class="muted">从站</label><input type="number" class="lv-in" data-k="slave" value="${s.slave}" min="1" max="247">
    <input type="text" class="nm" data-k="label" value="${s.label||''}" placeholder="点位名称">
    <input type="text" data-k="deviceId" value="${s.deviceId||''}" placeholder="通道ID" style="width:96px">
    <label class="checkbox"><input type="checkbox" class="indChk" ${hasLv?'checked':''}>独立阈值</label>
    <span class="lvSet" style="${hasLv?'':'display:none'}">
      <input type="number" class="lv-in" data-k="t1" value="${hasLv?s.levels.level1:config.globalLevels.level1}">
      <input type="number" class="lv-in" data-k="t2" value="${hasLv?s.levels.level2:config.globalLevels.level2}">
      <input type="number" class="lv-in" data-k="t3" value="${hasLv?s.levels.level3:config.globalLevels.level3}">
    </span>
    <button class="btn sm rmSlave">删</button>`;
  r.querySelector('.indChk').onchange=e=>{r.querySelector('.lvSet').style.display=e.target.checked?'':'none'};
  r.querySelector('.rmSlave').onclick=()=>{syncLinkFromDom(r.closest('.link-box'),l);l.slaves.splice(si,1);renderConfig()};
  r._slave=s;
  return r;
}
function syncLinkFromDom(container,l){
  container.querySelectorAll('.link-head [data-k]').forEach(inp=>{
    const k=inp.dataset.k;
    if(k==='mock')l.mock=inp.checked;
    else if(k==='port'||k==='interval'||k==='timeout')l[k]=parseInt(inp.value,10)||l[k];
    else l[k]=inp.value;
  });
  const rows=container.querySelectorAll('.slave-row');
  const newSlaves=[];
  rows.forEach(r=>{
    const g=(k)=>r.querySelector(`[data-k="${k}"]`);
    const s={slave:parseInt(g('slave').value,10)||1,label:g('label').value,deviceId:g('deviceId').value};
    if(r.querySelector('.indChk').checked){
      s.levels={level1:+g('t1').value,level2:+g('t2').value,level3:+g('t3').value};
    }
    newSlaves.push(s);
  });
  l.slaves=newSlaves;
}
function collectConfig(){
  const c=JSON.parse(JSON.stringify(config));
  c.globalLevels={level1:+$('#gT1').value,level2:+$('#gT2').value,level3:+$('#gT3').value};
  c.links=[];
  document.querySelectorAll('.link-box').forEach(d=>{syncLinkFromDom(d,d._link);c.links.push(d._link)});
  // DOM 是倒序展示，保存时还原为创建时间正序，避免下次渲染顺序来回翻转
  c.links.sort((a,b)=>(a.createdAt||0)-(b.createdAt||0));
  return c;
}
$('#addLink').onclick=()=>{config=collectConfig();config.links.push({createdAt:Date.now(),linkId:'L'+(config.links.length+1),host:'192.168.1.',port:4001,interval:1000,timeout:2000,retries:1,mock:true,slaves:[{slave:1,deviceId:'ESD-'+(config.links.length+1)+'-1',label:'新通道'}]});renderConfig()};
$('#saveCfg').onclick=()=>{
  config=collectConfig();
  if(!config.links.length){return hint('至少配置一条链路',true)}
  api.setConfig(config);
  $('#cfgMsg').textContent='已保存'+(collecting?'（采集中已热重启链路）':'');
  hint('配置已保存');
};
