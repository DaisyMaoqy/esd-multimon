const api=window.floatApi;
let lastLv=-1;
const AU={1:new Audio('audio/di.mp3'),2:new Audio('audio/didi.mp3'),3:new Audio('audio/dididi.mp3')};
const LVN=['正常','一级报警','二级报警','三级报警'];
const LVC=['#00d9ff','#ffd23f','#ff9f40','#ff6273'];
// 整数电压不带 .0（与实时监测页一致）
function fmtNum(n){ if(!Number.isFinite(n)) return '--'; const r=Math.round(n*10)/10; return Number.isInteger(r)?String(r):r.toFixed(1); }

api.onMulti(d=>{
  document.getElementById('mOn').textContent=d.onlineCount;
  document.getElementById('mOff').textContent=d.offlineCount;
  document.getElementById('mAl').textContent=d.alarmCount;
  const fan=d.fan||{total:0,running:0,standby:0,fault:0};
  const fanRow=document.getElementById('fanRow');
  if(fanRow) fanRow.style.display=fan.total?'':'none';
  document.getElementById('fRun').textContent=fan.running;
  document.getElementById('fStand').textContent=fan.standby;
  document.getElementById('fFault').textContent=fan.fault;
  const lv=d.worstLevel;
  document.getElementById('wLv').textContent = d.total? LVN[lv] : '待采集';
  document.getElementById('wLv').style.color = LVC[lv];
  const mv=d.worstValue*1000;
  document.getElementById('wV').textContent = d.worstValue!=null? ((mv>0?'+':'')+fmtNum(mv)+' V') : '--';
  document.getElementById('wV').style.color = LVC[lv];
  document.getElementById('wNm').textContent = d.worstLabel||'';
  document.getElementById('worstBox').style.borderColor = lv>=1? LVC[lv] : '#1c3450';
  const lk=document.getElementById('links');
  lk.innerHTML=(d.links||[]).map(l=>`<span class="lk ${l.connected?'on':''}">${l.linkId}${l.connected?'●':'○'}</span>`).join('')||'<span class="lk">未启动</span>';
  // 升级到更高等级才响，避免持续报警时反复鸣响
  if(lv>lastLv && lv>=1) beep(lv);
  lastLv=lv;
});
api.onConfig(c=>{ window._beep = c.beep; });
function beep(lv){
  if(window._beep===false) return;
  try{const a=AU[lv];if(a){a.currentTime=0;a.play().catch(()=>{})}}catch(e){}
}

const card=document.getElementById('card');
let dragging=false, startX=0, startY=0, moved=0, tickPending=false;

card.addEventListener('mousedown',e=>{
  if(e.button===2)return;
  if(e.target.id==='cl'){api.close();return}
  dragging=true;moved=0;startX=e.screenX;startY=e.screenY;
  api.ignoreMouse(false);
  api.dragStart();
});
window.addEventListener('mousemove',e=>{
  if(!dragging){hit(e);return}
  // 兜底：窗口外松开鼠标时收不到 mouseup，靠 buttons 判断结束拖拽
  if(e.buttons===0){ dragging=false; api.dragEnd(); return }
  moved=Math.max(moved, Math.abs(e.screenX-startX)+Math.abs(e.screenY-startY));
  // 拖拽位移全部在主进程按屏幕绝对坐标计算，这里只按帧节流触发，避免相对坐标取整抖动
  if(moved>4 && !tickPending){
    tickPending=true;
    requestAnimationFrame(()=>{ tickPending=false; if(dragging) api.dragTick(); });
  }
});
window.addEventListener('mouseup',()=>{
  if(!dragging)return;
  dragging=false;
  api.dragEnd();
  if(moved<=4) api.openMain();
});
card.addEventListener('contextmenu',e=>{e.preventDefault();api.contextMenu()});
// 透明区穿透：只有卡片区可交互
function hit(e){
  const r=card.getBoundingClientRect();
  const inside=e.clientX>=r.left&&e.clientX<=r.right&&e.clientY>=r.top&&e.clientY<=r.bottom;
  api.ignoreMouse(!inside);
}
api.ignoreMouse(true);
// 高度随内容（链路标签换行等）自适应，避免底部被裁
let lastH=0;
function syncHeight(){
  const h=Math.ceil(card.getBoundingClientRect().height);
  if(Math.abs(h-lastH)>=1){ lastH=h; api.resize(h); }
}
if(window.ResizeObserver) new ResizeObserver(syncHeight).observe(card);
window.addEventListener('load', syncHeight);
syncHeight();
