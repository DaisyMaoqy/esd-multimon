/* ===== js/core/state.js ===== */
/* core/state.js — 全局状态、常量与工具函数（拼接后共享同一作用域） */
const api = window.esdApi;
const LV = ['#00d9ff','#ffd23f','#ff9f40','#ff6273'];
const LVN = ['正常','一级','二级','三级'];
let config = null;
let collecting = false;
let devices = [];        // 最新快照数组
let selectedId = null;
let chartData = {};      // deviceId -> [{t,v,grade}]
const MAXPT = 60;
let lastBeep = {};       // deviceId -> ts
let chartHover=null;   // 悬停点：{x,y,index}，CSS 像素坐标
let fanStates = {};     // relayId -> 风机状态快照（state/connected/...）

function $(s){return document.querySelector(s)}
function el(tag,cls,html){const e=document.createElement(tag);if(cls)e.className=cls;if(html!=null)e.innerHTML=html;return e}
// 电压显示：整数不带 .0，非整数保留一位小数；先按 0.1 取整消除浮点误差
function fmtNum(n){ if(!Number.isFinite(n)) return '--'; const r=Math.round(n*10)/10; return Number.isInteger(r)?String(r):r.toFixed(1); }
function fmtVol(v){ if(v==null) return '--'; const n=v*1000; return (n>0?'+':'')+fmtNum(n); }
function fmtVolV(v){ if(v==null) return '--'; return fmtNum(v*1000); }
function niceStep(raw){ if(!(raw>0))return 1; const e=Math.pow(10,Math.floor(Math.log10(raw))),n=raw/e; return (n<=1?1:n<=2?2:n<=5?5:10)*e; }
function hms(ts){ try{return new Date(ts).toTimeString().slice(0,8)}catch(e){return ''} }
function pathName(p){try{return p.split(/[\\/]/).pop()}catch(e){return p}}
// 选中的点位若已不在最新快照中（如保存配置后链路重启），自动回落到第一个在线点位
function ensureSelection(){
  if(!devices.length){selectedId=null;chartHover=null;return}
  if(devices.some(x=>x.deviceId===selectedId))return;
  const firstLive=devices.find(x=>x.online&&!x.waiting);
  selectedId=(firstLive||devices[0]).deviceId;
  chartHover=null;
}
function hint(msg,err){const h=$('#hint');h.textContent=msg;h.className='hintbar'+(err?' err':'');h.style.display='block';clearTimeout(h._t);h._t=setTimeout(()=>h.style.display='none',4000)}

/* ===== js/features/config.js ===== */
/* features/config.js — 配置渲染：链路、从站通道、阈值、校验、保存 */
/* ---- 配置校验（参考 esd-screen-monitor）---- */
function cfgFieldLabel(el){ return el.dataset.field || '该字段'; }
function cfgValidationMessage(el){
  if(el.disabled) return '';
  const name=cfgFieldLabel(el), v=String(el.value).trim();
  if(el.dataset.required==='true' && !v) return name+'不能为空';
  if(!v) return '';
  const maxLen=parseInt(el.getAttribute('maxlength'),10);
  if(maxLen>0 && Array.from(v).length>maxLen) return name+'最长'+maxLen+'个字符';
  const digits=parseInt(el.dataset.digits,10);
  if(digits>0 && !/^\d+$/.test(v)) return name+'只能输入整数数字';
  if(el.type==='number'){
    const n=Number(v);
    if(!Number.isFinite(n)) return name+'不是有效数字';
    if(el.min!=='' && n<Number(el.min)) return name+'不能小于'+el.min;
    if(el.max!=='' && n>Number(el.max)) return name+'不能大于'+el.max;
  }
  // IPv4 必须四段 0–255；含 ':' 的按 IPv6 处理（只查长度，由 maxlength 约束）
  if(el.dataset.ip==='true' && !v.includes(':') && !/^(\d{1,3}\.){3}\d{1,3}$/.test(v))
    return name+'格式不正确，应形如 192.168.1.233';
  if(el.dataset.ip==='true' && /^(\d{1,3}\.){3}\d{1,3}$/.test(v) && v.split('.').some(x=>+x>255))
    return name+'格式不正确，每段应为 0–255';
  return '';
}
function validateCfgField(el, notify){
  if(el.disabled) return true;
  const msg=cfgValidationMessage(el);
  if(msg){ el.classList.add('cfg-invalid'); if(notify) hint(msg,true); return false; }
  el.classList.remove('cfg-invalid');
  return true;
}
// 同一 IP 下已占用的端口（以界面当前填写值为准，包含未保存的修改）
function usedPortsForHost(host, excludeBox){
  const used=[];
  document.querySelectorAll('#linkList .link-box').forEach(box=>{
    if(box===excludeBox) return;
    const h=box.querySelector('[data-k="host"]'), p=box.querySelector('[data-k="port"]');
    if(h && p && h.value.trim()===host) used.push(parseInt(p.value,10));
  });
  return used.filter(n=>Number.isFinite(n)&&n>0);
}
function nextPortForHost(host, excludeBox){
  const used=usedPortsForHost(host,excludeBox);
  let port=used.length?Math.max(...used)+1:4001;
  if(port>65535) port=4001;
  while(used.includes(port)&&port<65535) port++;
  return port;
}
function validateConfigForm(){
  const fields=[...document.querySelectorAll('#v-cfg input[data-field]:not(:disabled)')];
  for(const el of fields){
    if(!validateCfgField(el,true)){ el.focus(); return false; }
  }
  // 同一 IP 下端口不能重复
  const used=new Map();
  for(const box of document.querySelectorAll('#linkList .link-box')){
    const hostEl=box.querySelector('[data-k="host"]'), portEl=box.querySelector('[data-k="port"]');
    if(!hostEl||!portEl) continue;
    const host=hostEl.value.trim(), port=parseInt(portEl.value,10);
    if(!host||!Number.isFinite(port)) continue;
    const key=host+':'+port;
    if(used.has(key)){
      const msg='同一个 IP 下端口不能重复：'+key+' 已被 '+used.get(key)+' 使用';
      portEl.classList.add('cfg-invalid'); portEl.focus(); hint(msg,true); return false;
    }
    used.set(key,box.querySelector('[data-k="linkId"]').value||'另一链路');
  }
  // 继电器 / 风机池：启用项必填 IP；编号唯一
  const relayIds=new Map();
  for(const box of document.querySelectorAll('#relayList .relay-box')){
    const g=k=>box.querySelector(`[data-k="${k}"]`);
    const on=g('enabled').checked;
    const rid=(g('relayId').value.trim())||'未命名';
    if(relayIds.has(rid)){ hint('继电器编号重复：'+rid,g('relayId').focus()); return false; }
    relayIds.set(rid,true);
    if(!on) continue;
    const host=g('host').value.trim();
    if(!host){ hint('继电器【'+rid+'】启用时必须填写 IP',true); g('host').focus(); return false; }
    const hostMsg=cfgValidationMessage(g('host'));
    if(hostMsg){ hint(hostMsg,true); g('host').focus(); return false; }
  }
  // 阈值递增：全局 + 每个勾选了独立阈值的从站
  const groups=[{name:'全局阈值',t1:$('#gT1'),t2:$('#gT2'),t3:$('#gT3')}];
  document.querySelectorAll('#linkList .slave-row').forEach((row,i)=>{
    const chk=row.querySelector('.indChk');
    if(chk&&chk.checked){
      const g=k=>row.querySelector(`[data-k="${k}"]`);
      groups.push({name:`第${i+1}行独立阈值`,t1:g('t1'),t2:g('t2'),t3:g('t3')});
    }
  });
  for(const g of groups){
    if(!(Number(g.t1.value)<Number(g.t2.value) && Number(g.t2.value)<Number(g.t3.value))){
      const msg=g.name+'必须满足：一级 < 二级 < 三级';
      [g.t1,g.t2,g.t3].forEach(x=>x.classList.add('cfg-invalid'));
      g.t1.focus(); hint(msg,true); return false;
    }
  }
  return true;
}
// 输入时：超长截断、位数截断、清红框；失焦时校验并提示
document.addEventListener('input',e=>{
  const el=e.target;
  if(!el.matches||!el.matches('#v-cfg input[data-field]')) return;
  el.classList.remove('cfg-invalid');
  const maxLen=parseInt(el.getAttribute('maxlength'),10);
  if(maxLen>0 && el.type!=='number' && Array.from(el.value).length>maxLen)
    el.value=Array.from(el.value).slice(0,maxLen).join('');
  const digits=parseInt(el.dataset.digits,10);
  if(digits>0) el.value=el.value.replace(/\D/g,'').slice(0,digits);
});
document.addEventListener('change',e=>{
  const el=e.target;
  if(el.matches&&el.matches('#v-cfg input[data-field]')) validateCfgField(el,true);
});
function renderConfig(){
  $('#gT1').value=config.globalLevels.level1;
  $('#gT2').value=config.globalLevels.level2;
  $('#gT3').value=config.globalLevels.level3;
  renderMqtt();
  renderRelays();
  const box=$('#linkList'); box.innerHTML='';
  // 旧配置没有创建时间：按数组原顺序（旧→新）补时间戳，避免存量链路顺序被颠倒
  const now=Date.now();
  config.links.forEach((l,i)=>{if(!l.createdAt)l.createdAt=now-(config.links.length-i)*1000});
  // 链路按创建时间倒序展示：最新添加的排在最前；传真实索引保证删除/增删从站不串位
  config.links.slice().sort((a,b)=>b.createdAt-a.createdAt)
    .forEach(l=>box.appendChild(linkBox(l,config.links.indexOf(l))));
}

/* ---- MQTT 上报区块（P2：Broker/主题/节流基础项；点位身份字段随 P4 从站身份一起维护）---- */
const MQTT_STATE_NAMES={disabled:'未启用',idle:'空闲',connecting:'连接中',connected:'已连接',reconnecting:'重连中',error:'错误'};
function renderMqtt(){
  const sec=$('#mqttSec'); if(!sec) return;
  const m=config.mqtt||{};
  const set=(k,val)=>{
    const inp=sec.querySelector(`[data-k="${k}"]`); if(!inp) return;
    if(inp.type==='checkbox') inp.checked=!!val; else inp.value=val==null?'':val;
  };
  set('enabled',m.enabled); set('machineId',m.machineId); set('protocol',m.protocol);
  set('lineId',m.lineId);
  set('host',m.host); set('port',m.port); set('username',m.username); set('password',m.password);
  set('publishTopic',m.publishTopic); set('subscribeTopic',m.subscribeTopic); set('qos',m.qos);
  set('retain',m.retain); set('publishIntervalMs',m.publishIntervalMs);
  set('ioPollIntervalMs',m.ioPollIntervalMs);
  set('publishStatus',m.publishStatus); set('reportAlarmLevels',m.reportAlarmLevels);
}
function collectMqtt(){
  const sec=$('#mqttSec'); if(!sec) return;
  const m=config.mqtt||{};
  sec.querySelectorAll('[data-k]').forEach(inp=>{
    const k=inp.dataset.k;
    if(inp.type==='checkbox') m[k]=inp.checked;
    else if(k==='port'||k==='qos'||k==='publishIntervalMs'||k==='ioPollIntervalMs') m[k]=parseInt(inp.value,10)||0;
    else m[k]=inp.value;
  });
  config.mqtt=m;
}

/* ---- 继电器 / 风机池 ---- */
function relayOptions(selected){
  return '<option value="">不绑定</option>' + (config.relays||[])
    .map(r=>`<option value="${r.relayId}" ${r.relayId===selected?'selected':''}>${r.relayId}</option>`).join('');
}
function renderRelays(){
  const list=$('#relayList'); if(!list) return;
  list.innerHTML='';
  (config.relays||[]).forEach((r,i)=>list.appendChild(relayBox(r,i)));
}
function relayBox(r,ri){
  const ft=r.fanThreshold||{startV:1500,stopV:1200,manualSet:false};
  const d=el('div','relay-box');
  d.innerHTML=`
    <div class="relay-head">
      <label class="muted">编号</label><input type="text" data-k="relayId" maxlength="32" value="${r.relayId}" style="width:64px">
      <label class="checkbox"><input type="checkbox" data-k="enabled" ${r.enabled!==false?'checked':''}>启用</label>
      <label class="muted">IP</label><input type="text" data-k="host" data-ip="true" maxlength="45" value="${r.host||''}" placeholder="192.168.1.233">
      <label class="muted">端口</label><input type="number" data-k="port" min="1" max="65535" value="${r.port}" style="width:70px">
      <label class="muted">从站</label><input type="number" data-k="slaveId" min="1" max="247" value="${r.slaveId}" style="width:56px">
      <label class="muted">DO路</label><input type="number" data-k="doIndex" min="1" max="4" value="${r.doIndex}" style="width:56px">
      <label class="checkbox"><input type="checkbox" data-k="invertLogic" ${r.invertLogic?'checked':''}>常闭反转</label>
      <button class="btn sm rmRelay">删除</button>
    </div>
    <div class="relay-body">
      <label class="muted">超时ms</label><input type="number" data-k="connectTimeout" min="200" max="60000" value="${r.connectTimeout}" style="width:80px">
      <label class="muted">重连ms</label><input type="number" data-k="reconnectMs" min="1000" max="600000" value="${r.reconnectMs}" style="width:80px">
      <label class="checkbox"><input type="checkbox" data-k="manualSet" ${ft.manualSet?'checked':''}>独立阈值</label>
      <label class="muted">启动V</label><input type="number" data-k="startV" min="1" max="3000" value="${ft.startV}" ${ft.manualSet?'':'disabled'} style="width:76px">
      <label class="muted">停止V</label><input type="number" data-k="stopV" min="1" max="3000" value="${ft.stopV}" ${ft.manualSet?'':'disabled'} style="width:76px">
    </div>`;
  d.querySelector('.rmRelay').onclick=()=>{config.relays.splice(ri,1);renderRelays();renderConfig();};
  const manualChk=d.querySelector('[data-k="manualSet"]');
  const toggle=()=>{const on=manualChk.checked;d.querySelector('[data-k="startV"]').disabled=!on;d.querySelector('[data-k="stopV"]').disabled=!on;};
  manualChk.onchange=toggle;
  d._relay=r;
  return d;
}
function collectRelays(){
  const boxes=document.querySelectorAll('#relayList .relay-box');
  const out=[];
  boxes.forEach((box,i)=>{
    const g=k=>box.querySelector(`[data-k="${k}"]`);
    const manual=g('manualSet').checked;
    out.push({
      relayId:(g('relayId').value.trim())||('R'+(i+1)),
      enabled:g('enabled').checked,
      host:g('host').value.trim(),
      port:parseInt(g('port').value,10)||3022,
      slaveId:parseInt(g('slaveId').value,10)||1,
      doIndex:parseInt(g('doIndex').value,10)||1,
      invertLogic:g('invertLogic').checked,
      connectTimeout:parseInt(g('connectTimeout').value,10)||3000,
      reconnectMs:parseInt(g('reconnectMs').value,10)||5000,
      fanThreshold:{
        manualSet:manual,
        startV:parseInt(g('startV').value,10)||1500,
        stopV:parseInt(g('stopV').value,10)||1200
      }
    });
  });
  config.relays=out;
}
$('#addRelay').onclick=()=>{
  config.relays=config.relays||[];
  const n=config.relays.length+1;
  config.relays.push({relayId:'R'+n,enabled:true,host:'',port:3022,slaveId:1,doIndex:1,invertLogic:true,connectTimeout:3000,reconnectMs:5000,fanThreshold:{startV:1500,stopV:1200,manualSet:false}});
  renderRelays();
};
function updateMqttStatus(s){
  if(!s) return;
  const st=$('#mqttState'), stat=$('#mqttStat');
  if(st) st.textContent=s.enabled?(MQTT_STATE_NAMES[s.state]||s.state):'未启用';
  if(stat){
    const parts=[];
    if(s.host) parts.push(`${s.host}:${s.port}`);
    if(Number.isFinite(s.published)) parts.push(`已发 ${s.published}`);
    if(Number.isFinite(s.dropped)&&s.dropped>0) parts.push(`丢弃 ${s.dropped}`);
    if(s.lastError) parts.push('✗ '+s.lastError);
    stat.textContent=parts.join('  ·  ');
  }
}
api.onMqttStatus(updateMqttStatus);
$('#mqttTest').onclick=async()=>{
  collectMqtt();
  const r=await api.testMqtt(config.mqtt);
  hint(`${r.ok?'✓ ':'✗ '}${r.msg}`,!r.ok);
};
function linkBox(l,li){
  const d=el('div','link-box');
  const head=el('div','link-head');
  const enabled = l.enabled !== false;   // 未设置时默认连线，存量配置不受影响
  head.innerHTML=`
    <label class="muted">ID</label><input type="text" data-k="linkId" data-field="${l.linkId||''} ID" data-required="true" maxlength="32" value="${l.linkId}" style="width:56px">
    <label class="muted">IP</label><input type="text" data-k="host" data-field="${l.linkId||''} IP地址" data-required="true" data-ip="true" maxlength="45" value="${l.host}" placeholder="192.168.1.233">
    <label class="muted">端口</label><input type="number" data-k="port" data-field="${l.linkId||''} 端口" data-required="true" data-digits="5" min="1" max="65535" value="${l.port}" style="width:70px">
    <label class="muted">间隔ms</label><input type="number" data-k="interval" data-field="${l.linkId||''} 采集间隔" data-required="true" data-digits="6" min="200" max="600000" value="${l.interval}" style="width:66px">
    <label class="muted">超时ms</label><input type="number" data-k="timeout" data-field="${l.linkId||''} 超时时间" data-required="true" data-digits="5" min="2000" max="60000" value="${l.timeout}" style="width:66px">
    <label class="checkbox"><input type="checkbox" data-k="mock" ${l.mock?'checked':''}>模拟模式</label>
    <span class="link-mode" style="${l.mock?'display:none':''}"><button type="button" class="btn sm modeBtn ${enabled?'on':''}" data-on="1">连线</button><button type="button" class="btn sm modeBtn ${enabled?'':'on'}" data-on="0">离线</button></span>
    <button class="btn sm testBtn" style="${l.mock?'display:none':''}">测试连接</button>
    <button class="btn sm rmLink">删除链路</button>`;
  d.appendChild(head);
  (l.slaves||[]).forEach((s,si)=>d.appendChild(slaveRow(l,li,s,si)));
  const add=el('button','btn sm addSlave','＋ 添加从站通道');
  d.appendChild(add);
  // 事件
  head.querySelector('.rmLink').onclick=()=>{config.links.splice(li,1);renderConfig()};
  head.querySelector('.testBtn').onclick=()=>{syncLinkFromDom(d,l);api.testConnect(l.host,l.port,l.timeout);hint(`正在测试 ${l.host}:${l.port} …`)};
  // 模拟模式：隐藏测试连接与连线/离线开关（模拟天然在线）
  const mockChk=head.querySelector('[data-k="mock"]');
  mockChk.onchange=()=>{
    const on=mockChk.checked;
    head.querySelector('.testBtn').style.display=on?'none':'';
    head.querySelector('.link-mode').style.display=on?'none':'';
    if(!on) d.classList.toggle('link-offline',l.enabled===false);
    else d.classList.remove('link-offline');
  };
  // 连线 / 离线：非模拟链路可配置为停用，停用链路不启动采集
  head.querySelectorAll('.modeBtn').forEach(btn=>{
    btn.onclick=()=>{
      const on=btn.dataset.on==='1';
      l.enabled=on;
      head.querySelectorAll('.modeBtn').forEach(b=>b.classList.toggle('on',(b.dataset.on==='1')===on));
      d.classList.toggle('link-offline',!on);
      hint(on?`${l.linkId} 已设为连线`:`${l.linkId} 已设为离线，保存后生效`);
    };
  });
  if(!enabled) d.classList.add('link-offline');
  add.onclick=()=>{syncLinkFromDom(d,l);l.slaves.push({slave:(l.slaves.length?Math.max(...l.slaves.map(x=>x.slave)):0)+1,deviceId:l.linkId+'-'+((l.slaves.length)+1),label:'新通道',levels:null});renderConfig()};
  d._link=l;
  return d;
}
function slaveRow(l,li,s,si){
  const hasLv=!!(s.levels);
  const id=s.identity||{};
  const hasId=!!(id.sensorNumber||id.lineId||id.deviceType);
  const r=el('div','slave-row');
  const tag=l.linkId+'-'+(si+1);
  r.innerHTML=`
    <label class="muted">从站</label><input type="number" class="lv-in" data-k="slave" data-field="${tag} 从站地址" data-required="true" data-digits="3" min="1" max="247" value="${s.slave}">
    <input type="text" class="nm" data-k="label" data-field="${tag} 点位名称" data-required="true" maxlength="64" value="${s.label||''}" placeholder="点位名称">
    <input type="text" data-k="deviceId" data-field="${tag} 通道ID" data-required="true" value="${s.deviceId||''}" placeholder="通道ID" style="width:96px">
    <label class="muted">联动</label><select data-k="relayId" class="relaySel">${relayOptions(s.relayId||'')}</select>
    <label class="checkbox"><input type="checkbox" class="idChk" ${hasId?'checked':''}>身份</label>
    <span class="idSet" style="${hasId?'':'display:none'}">
      <input type="text" data-k="idSensorNumber" maxlength="64" value="${id.sensorNumber||''}" placeholder="编号，默认通道ID">
      <input type="text" data-k="idLineId" maxlength="64" value="${id.lineId||''}" placeholder="厂区，空=全局默认">
      <input type="text" data-k="idDeviceType" maxlength="64" value="${id.deviceType||''}" placeholder="型号，空=全局默认">
    </span>
    <label class="checkbox"><input type="checkbox" class="indChk" ${hasLv?'checked':''}>独立阈值</label>
    <span class="lvSet" style="${hasLv?'':'display:none'}">
      <input type="number" class="lv-in" data-k="t1" data-field="${tag} 一级阈值" data-required="true" data-digits="4" min="1" max="3000" value="${hasLv?s.levels.level1:config.globalLevels.level1}">
      <input type="number" class="lv-in" data-k="t2" data-field="${tag} 二级阈值" data-required="true" data-digits="4" min="1" max="3000" value="${hasLv?s.levels.level2:config.globalLevels.level2}">
      <input type="number" class="lv-in" data-k="t3" data-field="${tag} 三级阈值" data-required="true" data-digits="4" min="1" max="3000" value="${hasLv?s.levels.level3:config.globalLevels.level3}">
    </span>
    <button class="btn sm rmSlave">删</button>`;
  const idChk=r.querySelector('.idChk');
  idChk.onchange=e=>{
    const on=e.target.checked;
    const box=r.querySelector('.idSet'); box.style.display=on?'':'none';
    box.querySelectorAll('input').forEach(i=>i.disabled=!on);
  };
  if(!hasId) r.querySelectorAll('.idSet input').forEach(i=>i.disabled=true);
  r.querySelector('.indChk').onchange=e=>{
    const on=e.target.checked;
    const box=r.querySelector('.lvSet'); box.style.display=on?'':'none';
    box.querySelectorAll('input').forEach(i=>i.disabled=!on);
  };
  if(!hasLv) r.querySelectorAll('.lvSet input').forEach(i=>i.disabled=true);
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
  // enabled 由连线/离线按钮维护（已是 l.enabled），此处兜底：模拟链路强制在线
  if(l.mock) l.enabled=true;
  else if(typeof l.enabled!=='boolean') l.enabled=true;
  const rows=container.querySelectorAll('.slave-row');
  const newSlaves=[];
  rows.forEach(r=>{
    const g=(k)=>r.querySelector(`[data-k="${k}"]`);
    const old=r._slave||{};
    const oldId=old.identity||{};
    const slave=parseInt(g('slave').value,10)||1;
    const label=g('label').value.trim();
    const deviceId=g('deviceId').value.trim();
    const identity=Object.assign({},oldId,{
      addr:slave,
      name:label,
      sensorNumber:(g('idSensorNumber').value.trim()||deviceId),
      lineId:g('idLineId').value.trim(),
      deviceType:g('idDeviceType').value.trim()
    });
    const s={
      slave, label, deviceId,
      relayId:g('relayId').value||'',
      identity
    };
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
  collectMqtt();
  collectRelays();
  c.mqtt=JSON.parse(JSON.stringify(config.mqtt));
  c.relays=JSON.parse(JSON.stringify(config.relays||[]));
  c.links=[];
  document.querySelectorAll('.link-box').forEach(d=>{syncLinkFromDom(d,d._link);c.links.push(d._link)});
  // DOM 是倒序展示，保存时还原为创建时间正序，避免下次渲染顺序来回翻转
  c.links.sort((a,b)=>(a.createdAt||0)-(b.createdAt||0));
  return c;
}
$('#addLink').onclick=()=>{
  // 最新链路（列表顶部）未填完整时禁止新增，避免出现半截配置
  const first=$('#linkList .link-box');
  if(first){
    const rows=[...first.querySelectorAll('.slave-row')];
    if(!rows.length){hint('最新链路还没有从站通道，请先添加并填写点位信息',true);return}
    for(const row of rows){
      const need=[{n:'从站地址',e:row.querySelector('[data-k="slave"]')},{n:'点位名称',e:row.querySelector('[data-k="label"]')},{n:'通道ID',e:row.querySelector('[data-k="deviceId"]')}];
      const bad=need.find(x=>!x.e||!x.e.value.trim());
      if(bad){hint(`最新链路有点位未填写完整：【${bad.n}】为空，请先完善再新增链路`,true);if(bad.e)bad.e.focus();return}
    }
  }
  config=collectConfig();
  const n=config.links.length+1;
  const host='192.168.1.174';
  config.links.push({createdAt:Date.now(),linkId:'L'+n,host,port:nextPortForHost(host),interval:1000,timeout:2000,retries:1,mock:true,slaves:[{slave:1,label:'',deviceId:''}]});
  renderConfig();
};
document.querySelectorAll('.js-save-cfg').forEach(btn=>btn.onclick=()=>{
  if(!validateConfigForm()) return;   // 具体错误已由各校验分支提示并标红
  config=collectConfig();
  if(!config.links.length){return hint('至少配置一条链路',true)}
  api.setConfig(config);
  const msg='已保存'+(collecting?'（采集中已热重启链路）':'');
  document.querySelectorAll('.js-cfg-msg').forEach(el=>el.textContent=msg);
  hint('配置已保存');
});

/* ===== js/features/table.js ===== */
/* features/table.js — 总览表格与 KPI 指标 */
function renderTable(){
  const tb=$('#tbl tbody');
  // 在线优先，离线/未出数置后；稳定排序保留各组内原有顺序
  const rows=devices.slice().sort((a,b)=>{
    const ao=(a.online&&!a.waiting)?0:1, bo=(b.online&&!b.waiting)?0:1;
    return ao-bo;
  });
  // 复用行，增量更新
  const ids=rows.map(d=>d.deviceId);
  if(tb.childElementCount!==ids.length || [...tb.children].some((tr,i)=>tr.dataset.id!==ids[i])){
    tb.innerHTML='';
    rows.forEach(d=>{
      const tr=el('tr');tr.dataset.id=d.deviceId;
      tr.innerHTML=`<td><span class="ellip" title="${d.deviceId}">${d.deviceId}</span></td><td>${d.label||''}</td>
        <td class="tag-l">${d.host||''}:${d.port||''}</td><td>${d.slave||''}</td>
        <td class="vol"></td><td class="st"></td><td class="tp"></td>
        <td class="hm"></td><td class="fan"></td><td class="tm muted"></td>`;
      tr.onclick=()=>selectDevice(d.deviceId);
      tb.appendChild(tr);
    });
  }
  rows.forEach((d,i)=>{
    const tr=tb.children[i]; if(!tr)return;
    const vol=tr.querySelector('.vol'), st=tr.querySelector('.st');
    if(d.waiting||!d.online){vol.textContent='--';vol.style.color='var(--sub)';st.innerHTML='<span class="offline">离线</span>'}
    else{
      vol.textContent=fmtVol(d.value)+' V';
      vol.style.color=d.grade>=1?LV[d.grade]:'var(--ink)';
      st.innerHTML=`<span class="pill" style="background:${LV[d.grade]}">${LVN[d.grade]}</span>`;
    }
    tr.querySelector('.tp').textContent=d.temperature!=null?d.temperature:'-';
    tr.querySelector('.hm').textContent=d.humidity!=null?d.humidity:'-';
    tr.querySelector('.fan').innerHTML=fanCell(d);
    tr.querySelector('.tm').textContent=d.date?d.date.split(' ')[1]||d.date:'';
    if(d.deviceId===selectedId)tr.classList.add('sel');else tr.classList.remove('sel');
  });
}

// 风机状态分类：未联动 / 待机 / 离线 / 运行 / 故障
function fanCell(d){
  if(!d.relayId) return '<span class="fan-tag none">—</span>';
  const f=fanStates[d.relayId];
  if(!f) return '<span class="fan-tag idle">待机</span>';
  if(f.connected===false) return '<span class="fan-tag offline">离线</span>';
  if(f.state==='FAULT') return '<span class="fan-tag fault">故障</span>';
  if(['ON','MANUAL_ON','START_PENDING','STOP_PENDING'].includes(f.state)) return '<span class="fan-tag run">运行</span>';
  return '<span class="fan-tag idle">待机</span>';
}
function updateKpis(){
  const on=devices.filter(d=>d.online&&!d.waiting);
  const alarm=on.filter(d=>d.grade>=1);
  let worst=0,wd=null;on.forEach(d=>{if(d.grade>worst){worst=d.grade;wd=d}});
  $('#kTotal').textContent=devices.length;
  $('#kOnline').textContent=on.length;
  $('#kOffline').textContent=devices.length-on.length;
  $('#kAlarm').textContent=alarm.length;
  $('#kWorst').textContent=worst?LVN[worst]+'报警':'正常';
  $('#kWorst').style.color=worst?LV[worst]:'var(--green)';
  const lc=window._links||[];$('#linkOn').textContent=lc.filter(l=>l.connected).length+'/'+lc.length;
}

/* ===== js/features/buzzer.js ===== */
/* features/buzzer.js — 分级蜂鸣与蜂鸣开关 */
const AU={1:new Audio('audio/di.mp3'),2:new Audio('audio/didi.mp3'),3:new Audio('audio/dididi.mp3')};
function beep(lv){try{const a=AU[lv];if(a){a.currentTime=0;a.play().catch(()=>{})}}catch(e){}}
function syncBeepBtn(){const b=$('#beepBtn');if(!config)return;b.textContent=config.beep?'🔊 蜂鸣开':'🔇 蜂鸣关';b.classList.toggle('on',config.beep)}
$('#beepBtn').onclick=()=>{config.beep=!config.beep;api.setBeep(config.beep);syncBeepBtn()};

/* ===== js/features/gauge.js ===== */
/* features/gauge.js — 点位选择 + 弧形仪表绘制 */
function selectDevice(id){selectedId=id;renderTable();drawGauge();drawChart()}

function drawGauge(){
  const cv=$('#gauge'),ctx=cv.getContext('2d');
  const W=cv.width,H=cv.height;ctx.clearRect(0,0,W,H);
  const d=devices.find(x=>x.deviceId===selectedId);
  if(!selectedId||!d){
    $('#gTitle').textContent='单路详情';$('#gSub').textContent='';
    $('#gVol').textContent='--';$('#gVol').style.color='var(--ink)';
    $('#gLevel').textContent='请点击上方列表选择点位';
    $('#gTemp').textContent='--';$('#gHum').textContent='--';
    return;
  }
  const lv=(config&&config.globalLevels)||{level1:500,level2:1000,level3:1500}; const own=d.levels||lv;
  const cx=W/2,cy=H-18,R=130,a0=Math.PI, a1=Math.PI*2;
  // 量程 ±3000V 映射到 [a0,a1]；色带按阈值分区
  const VMAX=3000;
  const ang=v=>a0+(Math.max(-VMAX,Math.min(VMAX,v)+VMAX)/(2*VMAX))*(a1-a0);
  // 分段填充
  const segs=[[-VMAX,-own.level3,'#ff6273'],[-own.level3,-own.level2,'#ff9f40'],[-own.level2,-own.level1,'#ffd23f'],
             [-own.level1,own.level1,'#00d9ff'],[own.level1,own.level2,'#ffd23f'],[own.level2,own.level3,'#ff9f40'],[own.level3,VMAX,'#ff6273']];
  ctx.lineWidth=18;ctx.lineCap='butt';
  segs.forEach(s=>{ctx.beginPath();ctx.strokeStyle=s[2];ctx.globalAlpha=.85;ctx.arc(cx,cy,R,ang(s[0]),ang(s[1]));ctx.stroke()});
  ctx.globalAlpha=1;
  // 阈值刻度
  ctx.strokeStyle='#04121c';ctx.lineWidth=2;
  [own.level1,own.level2,own.level3,-own.level1,-own.level2,-own.level3].forEach(v=>{ctx.beginPath();ctx.moveTo(cx+Math.cos(ang(v))*(R-9),cy+Math.sin(ang(v))*(R-9));ctx.lineTo(cx+Math.cos(ang(v))*(R+9),cy+Math.sin(ang(v))*(R+9));ctx.stroke()});
  // 指针
  const vV=d.value!=null?d.value*1000:0;const pa=ang(vV);
  ctx.strokeStyle=d.online?(LV[d.grade]):'#556';ctx.lineWidth=4;ctx.lineCap='round';
  ctx.beginPath();ctx.moveTo(cx,cy);ctx.lineTo(cx+Math.cos(pa)*(R-14),cy+Math.sin(pa)*(R-14));ctx.stroke();
  ctx.fillStyle='#e8f1fb';ctx.beginPath();ctx.arc(cx,cy,6,0,7);ctx.fill();
  // 文字
  $('#gTitle').textContent=d.deviceId+' · '+(d.label||'');
  $('#gTitle').title=d.deviceId+' · '+(d.label||'');
  $('#gSub').textContent=(d.host||'')+':'+(d.port||'')+' 从站'+d.slave;
  $('#gVol').textContent=fmtVol(d.value)+' V';
  $('#gVol').style.color=d.grade>=1?LV[d.grade]:'var(--brand)';
  $('#gLevel').innerHTML=d.online?`<span style="color:${LV[d.grade]}">${LVN[d.grade]}${d.grade?'报警':''}</span>`:'<span class="offline">通道离线</span>';
  $('#gTemp').textContent=d.temperature!=null?d.temperature:'--';
  $('#gHum').textContent=d.humidity!=null?d.humidity:'--';
}

/* ===== js/features/chart.js ===== */
/* features/chart.js — 趋势曲线：XY 轴自适应 + 悬停提示 + canvas 尺寸同步 */

/* 趋势曲线：XY 轴随数据自适应（仿 esd-desktop 的 yAxis.scale:true）
   整张图统一在 CSS 像素坐标系绘制：canvas 缓冲区是物理像素，先按 DPR 缩放，
   字号/线宽/内距都用 CSS 值，跨显示比例观感一致。 */
function drawChart(){
  if(!config) return;   // 配置尚未从主进程加载完成，等待 fitChart/数据到达后再画
  const cv=$('#chart'),ctx=cv.getContext('2d');
  const k=window.devicePixelRatio||1;
  const W=cv.width/k, H=cv.height/k;
  ctx.setTransform(1,0,0,1,0,0);ctx.clearRect(0,0,cv.width,cv.height);
  ctx.save();ctx.scale(k,k);
  const arr=chartData[selectedId]||[];
  const dev=devices.find(x=>x.deviceId===selectedId)||{};
  const lv=dev.levels||config.globalLevels;
  const padL=52,padR=16,padT=16,padB=26;
  const plotW=W-padL-padR, plotH=H-padT-padB, x0=padL, y0=padT;
  $('#cRange').textContent='量程 自适应';

  if(!selectedId||!arr.length){
    ctx.fillStyle='#5f7691';ctx.font='13px sans-serif';ctx.fillText('暂无数据',W/2-30,H/2);
    ctx.restore();
    return;
  }

  // ---- Y 轴：按当前点位数据 min/max 自适应，留 15% 余量 ----
  const vals=arr.map(p=>p.v*1000).filter(Number.isFinite);
  let vmin=vals.length?Math.min(...vals):0, vmax=vals.length?Math.max(...vals):1;
  let span=vmax-vmin;
  if(span<1){const mid=(vmax+vmin)/2;vmin=mid-0.5;vmax=mid+0.5;span=1} // 恒定值给最小跨度，避免除零
  const margin=span*0.15;vmin-=margin;vmax+=margin;
  const yof=v=>y0+(vmax-v)/(vmax-vmin)*plotH;

  // Y 轴刻度（取整齐步长）
  const step=niceStep((vmax-vmin)/4);
  ctx.font='10px sans-serif';ctx.textAlign='right';ctx.textBaseline='middle';
  for(let g=Math.ceil(vmin/step)*step; g<=vmax+1e-9; g+=step){
    const y=yof(g);
    ctx.strokeStyle='#1e3047';ctx.lineWidth=1;
    ctx.beginPath();ctx.moveTo(x0,y);ctx.lineTo(W-padR,y);ctx.stroke();
    ctx.fillStyle='#7f97b0';ctx.fillText(step<1?g.toFixed(1):g.toFixed(0),x0-6,y);
  }
  // 零线（在可视范围内时）
  if(vmin<0&&vmax>0){const y=yof(0);ctx.strokeStyle='#2c4a6b';ctx.beginPath();ctx.moveTo(x0,y);ctx.lineTo(W-padR,y);ctx.stroke()}
  // 阈值线：仅落在可视范围内才绘制
  [[lv.level1,'#ffd23f'],[lv.level2,'#ff9f40'],[lv.level3,'#ff6273']].forEach(t=>{
    [t[0],-t[0]].forEach(v=>{ if(v>=vmin&&v<=vmax){
      const y=yof(v);ctx.save();ctx.setLineDash([5,4]);ctx.globalAlpha=.75;ctx.strokeStyle=t[1];
      ctx.beginPath();ctx.moveTo(x0,y);ctx.lineTo(W-padR,y);ctx.stroke();ctx.restore();
    }});
  });

  // ---- X 轴：按点序均分，底部标注实际时间 ----
  const n=arr.length;
  const xof=i=>x0+(n<=1?plotW/2:i/(n-1)*plotW);
  ctx.textAlign='center';ctx.textBaseline='top';ctx.fillStyle='#7f97b0';
  const labelCount=Math.min(6,n);
  for(let k=0;k<labelCount;k++){
    const i=labelCount===1?0:Math.round(k*(n-1)/(labelCount-1));
    ctx.fillText(hms(arr[i].t),xof(i),y0+plotH+7);
  }

  // 曲线 + 数据点（按等级上色）
  ctx.beginPath();ctx.moveTo(xof(0),yof(arr[0].v*1000));
  arr.forEach((p,i)=>ctx.lineTo(xof(i),yof(p.v*1000)));
  ctx.strokeStyle='#00d9ff';ctx.lineWidth=2;ctx.stroke();
  arr.forEach((p,i)=>{ctx.fillStyle=LV[p.grade]||'#00d9ff';ctx.beginPath();ctx.arc(xof(i),yof(p.v*1000),3,0,7);ctx.fill()});

  // ---- 悬停提示：十字准线 + 数值气泡 ----
  if(chartHover && chartHover.index<n){
    const i=chartHover.index, p=arr[i];
    const hx=xof(i), hy=yof(p.v*1000);
    ctx.save();
    ctx.strokeStyle='rgba(0,217,255,.55)';ctx.lineWidth=1;ctx.setLineDash([4,4]);
    ctx.beginPath();ctx.moveTo(hx,y0);ctx.lineTo(hx,y0+plotH);ctx.stroke();   // 竖准线
    ctx.beginPath();ctx.moveTo(x0,hy);ctx.lineTo(W-padR,hy);ctx.stroke();     // 横准线
    ctx.restore();
    ctx.fillStyle='#fff';ctx.beginPath();ctx.arc(hx,hy,4.5,0,7);ctx.fill();
    // 气泡内容：时间 + 电压 + 等级
    const val=(p.v*1000);
    const line1=hms(p.t), line2=(val>0?'+':'')+fmtNum(val)+' V';
    const lvName=['正常','一级报警','二级报警','三级报警'][p.grade]||'';
    // 每行用各自的字体测量：数值是 bold 15px，统一按 11px 量会偏窄导致文字溢出框外
    ctx.font='11px sans-serif';   const w1=ctx.measureText(line1).width;
    ctx.font='bold 15px sans-serif'; const w2=ctx.measureText(line2).width;
    ctx.font='10px sans-serif';   const w3=ctx.measureText(lvName).width;
    const w=Math.max(w1,w2,w3)+36;   // 左右各 18px 内距，避免大字贴边
    const h=54;
    let bx=hx+12, by=hy-h-12;
    if(bx+w>W-6) bx=hx-w-12;   // 右侧空间不足则翻到左边
    if(by<y0) by=hy+12;        // 顶部空间不足则翻到下方
    ctx.fillStyle='rgba(6,20,42,.96)';ctx.strokeStyle='#1d5b9e';ctx.lineWidth=1;
    ctx.beginPath();ctx.roundRect?ctx.roundRect(bx,by,w,h,6):ctx.rect(bx,by,w,h);ctx.fill();ctx.stroke();
    ctx.textAlign='left';ctx.textBaseline='top';
    ctx.fillStyle='#7fa8d4';ctx.font='11px sans-serif';ctx.fillText(line1,bx+10,by+8);
    ctx.fillStyle=LV[p.grade]||'#00d9ff';ctx.font='bold 15px sans-serif';ctx.fillText(line2,bx+10,by+23);
    ctx.fillStyle='#7f97b0';ctx.font='10px sans-serif';ctx.fillText(lvName,bx+10,by+41);
  }

  ctx.restore();
  $('#cRange').textContent=`自适应 ${vmin.toFixed(0)} ~ ${vmax.toFixed(0)} V`;
}

/* 趋势图 canvas 自适应卡片尺寸（消除留白） */
function fitChart(){
  const cv=$('#chart');
  const r=cv.getBoundingClientRect();
  // 视图隐藏时 rect 为 0，若据此把缓冲区设成 1x1 会破坏 canvas 固有宽高比，
  // 导致切回后 flex 按 1:1 算出偏大高度（并被 ResizeObserver 固化）。隐藏时直接跳过。
  if(r.width<2||r.height<2) return;
  const dpr=window.devicePixelRatio||1;
  const w=Math.max(1,Math.round(r.width*dpr)), h=Math.max(1,Math.round(r.height*dpr));
  if(cv.width!==w||cv.height!==h){cv.width=w;cv.height=h}
  drawChart();
}

/* 趋势图鼠标悬停 */
(function(){
  const cv=$('#chart');
  function locate(e){
    const r=cv.getBoundingClientRect();
    // 与绘制统一使用 CSS 像素坐标（drawChart 已按 DPR 缩放上下文）
    const cx=e.clientX-r.left, cy=e.clientY-r.top;
    const arr=chartData[selectedId]||[];
    if(!arr.length||cx<52||cx>r.width-16||cy<16||cy>r.height-26){chartHover=null;return false}
    const n=arr.length;
    const idx=Math.round((cx-52)/(r.width-52-16)*(n-1));
    chartHover={x:cx,y:cy,index:Math.max(0,Math.min(n-1,idx))};
    return true;
  }
  cv.addEventListener('mousemove',e=>{ if(locate(e)) drawChart(); });
  cv.addEventListener('mouseleave',()=>{ if(chartHover){chartHover=null;drawChart()} });
})();

/* ===== js/features/data.js ===== */
/* features/data.js — IPC 事件接线：数据到达、配置、采集状态、通知 */
api.onData(d=>{
  devices=d.devices; window._links=d.links;
  // 首次有数据、或保存配置后原选中点位已不存在时，自动选中第一个在线点位
  ensureSelection();
  d.devices.forEach(x=>{
    if(x.online&&!x.waiting){
      (chartData[x.deviceId]=chartData[x.deviceId]||[]).push({t:x.ts||Date.now(),v:x.value,grade:x.grade});
      if(chartData[x.deviceId].length>MAXPT)chartData[x.deviceId].shift();
      // 分级蜂鸣（等级变化时触发，升/降都响；降到 0 级正常态不响；节流1.2s，略大于采集周期）
      if(config&&config.beep&&x.gradeChanged&&x.grade>=1){
        const nowT=Date.now();
        if(!lastBeep[x.deviceId]||nowT-lastBeep[x.deviceId]>1200){lastBeep[x.deviceId]=nowT;beep(x.grade);}
      }
    }
  });
  renderTable();updateKpis();drawGauge();drawChart();
});
api.onConfig(c=>{config=c;renderConfig();syncBeepBtn();ensureSelection();drawGauge();drawChart()});
api.onCollectState(s=>{collecting=s.collecting;$('#startBtn').style.display=collecting?'none':'';$('#stopBtn').style.display=collecting?'':'none';$('#collectDot').className='dot '+(collecting?'on':'off');$('#collectText').textContent=collecting?'采集中':'未采集';$('#csvChk').checked=s.saveCsv});
api.onAppError(m=>hint(m,true));
api.onNotice&&api.onNotice(n=>hint(n.msg, n.level==='warn'));
api.onCsvInfo(d=>{$('#csvName').textContent=pathName(d.file)});
api.onCsvDone(d=>{$('#csvName').textContent=pathName(d.file);$('#csvCount').textContent=d.count;hint(`采集结束，已保存 ${d.count} 条 → ${pathName(d.file)}`)});
api.onTestResult(r=>{hint(`${r.host}:${r.port} ${r.ok?'✓ 连接成功':'✗ '+r.msg}`,!r.ok)});

// 风机状态：启动拉取全量，之后按广播增量更新
(async()=>{ try{ fanStates=(await api.getAllFanStates())||{}; renderTable(); }catch(_){} })();
api.onFanState(p=>{
  if(p&&p.relayId){ fanStates[p.relayId]=Object.assign({},fanStates[p.relayId],p.state); renderTable(); }
});

/* ===== js/features/tabs.js ===== */
/* features/tabs.js — 标签页切换与采集控制按钮 */
document.querySelectorAll('.tab').forEach(t=>t.onclick=()=>{
  document.querySelectorAll('.tab').forEach(x=>x.classList.remove('active'));
  document.querySelectorAll('.view').forEach(x=>x.classList.remove('active'));
  t.classList.add('active');$('#v-'+t.dataset.v).classList.add('active');
  // 切回监控页后布局完成，重新同步 canvas 分辨率，避免高度漂移
  if(t.dataset.v==='mon') requestAnimationFrame(()=>requestAnimationFrame(fitChart));
});
$('#startBtn').onclick=()=>{api.start({saveCsv:$('#csvChk').checked});hint('已开始采集')};
$('#stopBtn').onclick=()=>api.stop();
$('#floatBtn').onclick=()=>api.toggleFloat();

/* ===== js/app.js ===== */
/* app.js — 初始化入口：读取配置、建空表、同步 canvas 尺寸 */
(async()=>{
  config=await api.getConfig();
  renderConfig();syncBeepBtn();
  // 先按配置的通道建空表
  devices=[];renderTable();
  fitChart();
})();
window.addEventListener('resize',fitChart);
if(window.ResizeObserver) new ResizeObserver(fitChart).observe(document.querySelector('.chart-card'));
