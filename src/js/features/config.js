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
