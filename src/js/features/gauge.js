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
